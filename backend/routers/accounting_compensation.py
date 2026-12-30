"""Accounting -> Reporting -> Employee Compensation (Neil, 10/15: "We still
need to make employee compensation report"; rebuilt from the ledger after the
10/27 call with Charmi, items 11-17).

Three reads:

  /accounting/compensation/report   per employee, Intacct's Employee
      Compensation Report: Payroll Expenses (Bonus, Salaried / Hourly
      Payroll), Benefits (401(k) and Health Insurance - Company), Employer
      Payroll Taxes (FUTA, Medicare, Social Security, SUTA, CA Employment
      Training Tax), Other Benefits (by account), Workers' Comp, Total
      Employer Expenses, and
      the employee's side: Deductions from Gross Pay, Employee Taxes Withheld
      (Federal, Medicare, Social Security, SDI, State) and Employee Net Pay -
      for the months asked and the same months a year before (Intacct's
      "Year Ending" and prior-year columns). Every figure is the LEDGER's: the
      lines carrying the Intacct Employee dimension, read through the
      accounting app's buckets (by=employee), never the accounting database -
      so a correction made in Intacct shows on the next Sync (Charmi, 15:41:
      "when I fix it in Intacct, Nexus should fix it too"). Before 10/27 wages
      came from Time Clock's payroll cards (Valinda Cranfill: 3,540.23 against
      Intacct's 52,123.06).
  /accounting/compensation/lines    the ledger lines behind one figure (item
      17: "everything should have the drill down option").
  /accounting/compensation/people   hours per employee from Time Clock's
      payroll card for each month (`_compute_timecard` / `_fixed_card` through
      accounting_allocations._people_and_cards, the Allocations engine) -
      regular, overtime / double time, sick and vacation (no Personal: item
      15, "either it is sick or vacation"). The screen labels them as Time
      Clock's. There is NO second pay computation here. Intacct's own Hours
      Worked and Accruals are the payroll file's statistical accounts (P.REG,
      P.OHR, P.SHR, P.VHR in the STAT journal), which the accounting app
      leaves out when it builds its ledger - so they cannot be read here yet.

  /accounting/compensation/pay      per person in People (Neil, 12/01/2026:
      "pull in employee rate history and tenure with the company as well as
      current salary or pay details"): hire date and tenure, employment
      type, the pay in force today with the day it took effect, the
      Annualized Base, the last change and every change on record. It reads
      the pay SETUP - PayrollRate and PayrollRateHistory, through Pay &
      Benefits' own history rule (hr.rate_history_list) - never a second
      one, and never the ledger: what was PAID stays the ledger's. Nexus
      holds a change only from the day it was first recorded here; `historyFrom`
      says which day that is so the screen can say what it does not know.

Who may read it: wages for everyone are payroll figures. The gate is the
strictest one already used for them (Accounting > Allocations): the FULL level
on the Accounting grant (administrators bypass, as everywhere), a fresh
step-up, AND no entity limit - the roster covers every company, so there is
no part of it to show a person limited to certain entities (CR-02: the
policy is `COMP_ENTITY_SCOPED_POLICY` in accounting_assumptions.py). The pay
setup and its history ride the same gate and no new grant (Neil, 12/01/2026:
whoever opens this report today also sees pay history). The HR record's
compensation block itself (benefits, bank accounts, GSTIN - the hr_comp
grant) is still not read; from People come the workers' comp rate
(models.WorkersCompRate, item 14), the start date and the pay setup. No
figure is ever logged.

SPEED (CR-02, Oct 23 2026: Jan-Sep "never finished loading"): the Time Clock
engine is built for one card at a time and made ~26 database round trips per
person per month. The pass now runs inside read_memo.memoized (an identical
SELECT is answered once) with each month's punches, finalizations, idle
frames and punch requests preloaded (timeclock.preload_range) and the CA
waiver / premium rows preloaded (ca_breaks.preload). A run is refused up
front past COMP_MAX_PERSON_MONTHS and stopped past COMP_TIME_BUDGET_SEC, both
with a 422 that says what to do (a 5xx would be retried by the browser and
raise the "reconnecting" banner). The ledger report is one buckets read per
calendar year in each period, so it is on screen while the hours still build.

LEDGER LINES (comp_line below). The payroll accounts the Import Hub's payroll
file posts to (payrollConvert.js DEFAULT_PAYROLL_MAPPING - the accounts on the
OSM payroll file Charmi shared) are named by number in ACCOUNT_LINES; any
other account goes by its title. On cost accounts (cogs, expense,
other_expense; amount = debits less credits): payroll taxes first, then
bonus, 401(k) / retirement, health / dental / vision, wages; EVERY other cost
line carrying an employee is Other Benefits, by account (item 12: "anytime a
transaction has an employee name attached to it, it should be considered as
a part of the compensation" - the fuel on a company card). On balance-sheet
accounts only the employee's side of pay counts - what was withheld or
deducted (a credit, so a negative figure); net pay owed, cash, cards and the
employer-tax liabilities are not compensation. Health insurance is split by
side: the company's premium is the debit, the employee's share deducted from
pay is the credit the payroll file posts to the same account (61903). Income
accounts never count.

THE 12/17/2026 PASS (Neil: "see an individual employee in a very clear manner
... how much of a bonus we want to give and what they've earned to date as
well as what may have been spent on their behalf"). Checked against the 2026
ledger in production; the rules are written for what is really booked.

  Two readings of the same lines. The INTACCT LAYOUT is unchanged: every
  other cost line carrying the person is Other Benefits (item 12) and Total
  Employer Expenses adds them, so the layout still ties to Intacct's own
  report. Beside it every cost line also has a KIND, and with_totals adds the
  kinds up ONCE, here, so no screen works a figure out:
      paid      what went TO the person: wages (regular, sick 61906, vacation
                61907, overtime, bonus) and FEES booked to them (professional
                services, subcontractors - a contractor's pay; Neil,
                12/17/2026: fees paid through another vendor count, naming the
                vendor)
      onTop     what the company paid on top: benefits, employer payroll
                taxes, workers' comp
      support   spent in support of their work (fuel, materials, software ...)
      allIn     paid + onTop + support
      advances  cash advances (63306): given less repaid. SHOWN, never counted
                as cost - it is money owed back, not pay.

  The employee's side comes from the PAYROLL JOURNAL alone (PAYROLL_JOURNALS,
  a second buckets read). Read from every journal, the remittances paying the
  withholding over (general journal debits to 238xx) netted against what was
  withheld and the 23813 debits counted as pay: Net Pay read 912,688 for 2026
  against the 861,416 payroll paid. Net Pay is now the person's own paycheck
  lines - gross, less deductions and taxes withheld, with whatever else rode
  the paycheck (an advance repaid, a fuel reimbursement) - and `netPayBooked`
  is what the payroll journal credited to Payroll Liability (23700) for them.
  The two agree unless a payroll entry's net pay line is tagged to somebody
  else (3 people in 2026); `netPayGap` says so and the screen shows it. With
  payroll and no payroll-journal lines (per-person payroll starts in 2024)
  Net Pay is None: not known, never a wrong figure.

  LIKE FOR LIKE: a period still running is read through today (Pacific) and
  its prior period through the same day a year before (`through`). People
  with something only in the prior period are rows too (`priorOnly`), so the
  prior total is everybody's.

  NOT CHANGED, on purpose (Neil, 12/17/2026: confirm with Charmi first):
  Health Insurance (Company) is still the debits on 61903 and the 401(k)
  company contribution still every line on its account.
"""
import asyncio
import json
import re
import time
from datetime import date, datetime, timedelta, timezone
from typing import Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import event
from sqlalchemy.orm import Session

import accounting_assumptions as A
import database
import models
import read_memo
from auth import require_module_grant
from database import get_db
from routers import accounting
from routers.accounting import _limit, entity_scope
from routers.stepup import require_stepup

SCOPED_REFUSED = ("Your Accounting access is limited to certain entities, and Compensation lists wages for every "
                  "company's people, so it is not available to you. Ask a Super Administrator to remove the entity limit "
                  "on Accounting > Access if you should see the whole payroll.")


def comp_scope(scope: dict = Depends(entity_scope)) -> dict:
    """require_unlimited, with CR-02's policy for a Full-level person who has
    entity rows (accounting_assumptions.COMP_ENTITY_SCOPED_POLICY)."""
    if scope["allowed"] is not None and A.COMP_ENTITY_SCOPED_POLICY != "all":
        raise HTTPException(status_code=403, detail=SCOPED_REFUSED)
    return scope


router = APIRouter(
    prefix="/accounting/compensation",
    tags=["Accounting"],
    dependencies=[Depends(require_module_grant("accounting", "full")), Depends(comp_scope)],
)

MAX_MONTHS = 12
_MONTH = re.compile(r"^\d{4}-\d{2}$")
# Time Clock minutes per month. No Personal: time off is Sick or Vacation (10/27 item 15).
_MIN_KEYS = ("regMin", "otMin", "dtMin", "sickMin", "vacationMin")


def _r2(v) -> float:
    return round(float(v or 0) + 0.0, 2)


def month_list(from_: str, to: str) -> list[str]:
    """Every "YYYY-MM" from `from_` to `to`, inclusive (at most 12)."""
    for v, what in ((from_, "from"), (to, "to")):
        if not v or not _MONTH.match(v) or not 1 <= int(v[5:7]) <= 12 or not 1990 <= int(v[:4]) <= 2100:
            raise HTTPException(status_code=400, detail=f"{what} must be YYYY-MM")
    if from_ > to:
        raise HTTPException(status_code=400, detail="from must be on or before to")
    out, y, m = [], int(from_[:4]), int(from_[5:7])
    while f"{y:04d}-{m:02d}" <= to:
        out.append(f"{y:04d}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
        if len(out) > MAX_MONTHS:
            raise HTTPException(status_code=400, detail=f"Pick at most {MAX_MONTHS} months.")
    return out


def month_end(month: str) -> str:
    first = datetime.strptime(month, "%Y-%m").date()
    nxt = date(first.year + (first.month == 12), 1 if first.month == 12 else first.month + 1, 1)
    return (nxt - timedelta(days=1)).isoformat()


def person_month(person: dict, card: dict) -> dict:
    """One person's figures for one month from their payroll card. A salaried
    (fixed) person is not paid overtime, so all their worked time is regular."""
    t = card.get("totals") or {}
    mins = {k: int(t.get(k) or 0) for k in _MIN_KEYS}
    fixed = person.get("payType") == "fixed"
    if fixed:
        mins["regMin"] += mins["otMin"] + mins["dtMin"]
        mins["otMin"] = mins["dtMin"] = 0
        rate = _r2(card.get("monthlySalary") or t.get("monthlySalary"))
    else:
        rate = _r2(card.get("rate"))
    return {**mins, "wages": _r2(t.get("totalPay")), "rate": rate,
            "currency": card.get("currency") or person.get("currency") or "USD"}


def summarize(months: list[tuple[str, list[dict], dict]], titles: dict[str, str]) -> dict:
    """Add the months up per person, then total by company, by department and
    per currency. `months` = [(month, people, cards)] as
    _people_and_cards returns them; `titles` = email -> job title. Pure."""
    people: dict[str, dict] = {}
    for month, roster, cards in months:
        for p in roster:
            card = cards.get(p["email"]) or {}
            pm = person_month(p, card)
            if pm["wages"] == 0 and not any(pm[k] for k in _MIN_KEYS):
                continue
            cur = people.get(p["email"])
            if cur is None:
                cur = people[p["email"]] = {
                    "email": p["email"], "name": p.get("name") or p["email"], "employeeId": p.get("employeeId") or "",
                    "company": p.get("company") or "", "companyName": p.get("companyName") or "",
                    "department": p.get("department") or "", "title": titles.get(p["email"], ""),
                    "payType": "salary" if p.get("payType") == "fixed" else "hourly",
                    "currency": pm["currency"], "rate": pm["rate"], "rates": [], "months": 0,
                    **{k: 0 for k in _MIN_KEYS}, "wages": 0.0,
                }
            for k in _MIN_KEYS:
                cur[k] += pm[k]
            cur["wages"] = _r2(cur["wages"] + pm["wages"])
            cur["months"] += 1
            # The latest month's rate is the one shown; a change is flagged.
            cur["rate"] = pm["rate"] or cur["rate"]
            if pm["rate"] and pm["rate"] not in cur["rates"]:
                cur["rates"].append(pm["rate"])
    rows = sorted(people.values(), key=lambda r: (r["companyName"].lower(), r["department"].lower(), r["name"].lower()))
    for r in rows:
        r["rateChanged"] = len(r.pop("rates")) > 1
        r["overtimeMin"] = r["otMin"] + r["dtMin"]
        r["leaveMin"] = r["sickMin"] + r["vacationMin"]
    return {
        "people": rows,
        "byCompany": group(rows, lambda r: (r["company"], r["companyName"] or "No Company")),
        "byDepartment": group(rows, lambda r: (r["department"], r["department"] or "No Department")),
        "totals": group(rows, lambda r: ("", "Total")),
    }


def group(rows: list[dict], key) -> list[dict]:
    """Sums per group AND currency (wages in USD and INR are never added)."""
    out: dict[tuple, dict] = {}
    for r in rows:
        k, label = key(r)
        g = out.setdefault((k, r["currency"]), {"key": k, "label": label, "currency": r["currency"], "people": 0,
                                                  **{m: 0 for m in _MIN_KEYS}, "overtimeMin": 0, "leaveMin": 0, "wages": 0.0})
        g["people"] += 1
        for m in (*_MIN_KEYS, "overtimeMin", "leaveMin"):
            g[m] += r[m]
        g["wages"] = _r2(g["wages"] + r["wages"])
    return sorted(out.values(), key=lambda g: (g["label"].lower(), g["currency"]))


def _day_after(iso: str) -> str:
    return (date.fromisoformat(iso) + timedelta(days=1)).isoformat()


def _slim(card: dict) -> dict:
    """What person_month reads - the full card (every segment of every day) is
    not kept for twelve months of everyone."""
    return {k: card[k] for k in ("rate", "monthlySalary", "currency", "totals") if k in card}


class TooSlow(Exception):
    pass


def _people_sync(db: Session, months: list[str], deadline: Optional[float] = None) -> dict:
    """Every month's roster and cards (the Allocations engine), added up. The
    repeated reads are memoized and each month's rows preloaded - see SPEED
    above. Raises TooSlow when `deadline` (time.monotonic()) passes."""
    import ca_breaks
    from routers import timeclock
    from routers.accounting_allocations import _people_and_cards
    per_month, roster_max = [], 0
    stats: dict = {}
    first, last = f"{months[0]}-01", month_end(months[-1])

    def drop_preloads(session):
        # A commit mid-pass (Time Clock creates a missing monitoring policy on
        # first read) expires every loaded row: the readers then go back to
        # the database instead of refreshing preloaded rows one by one.
        timeclock.clear_range_preload(session)
        ca_breaks.clear_preload(session)
    event.listen(db, "after_commit", drop_preloads)
    try:
        with read_memo.memoized(db, deadline=deadline, stats=stats):
            emails = [(e.work_email or "").lower() for e in db.query(models.NexusEmployee).all() if e.work_email]
            ca_breaks.preload(db, emails, first, last)
            try:
                for m in months:
                    if deadline is not None and time.monotonic() > deadline:
                        raise TooSlow()
                    # One day past the month: the engine borrows the next
                    # morning's clock-out for an overnight shift.
                    timeclock.preload_range(db, f"{m}-01", _day_after(month_end(m)))
                    try:
                        people, cards = _people_and_cards(db, m)
                    finally:
                        timeclock.clear_range_preload(db)
                    roster_max = max(roster_max, len(people))
                    per_month.append((m, people, {em: _slim(c) for em, c in cards.items()}))
            finally:
                ca_breaks.clear_preload(db)
            titles = {(e.work_email or "").lower(): (e.job_title or e.designation or "")
                      for e in db.query(models.NexusEmployee).all() if e.work_email}
            punches = (db.query(models.TimePunch).filter(models.TimePunch.voided == 0, models.TimePunch.local_date >= first,
                                                         models.TimePunch.local_date <= last).count())
            rated = db.query(models.PayrollRate).count()
    except read_memo.TimeBudgetExceeded as e:
        raise TooSlow() from e
    finally:
        event.remove(db, "after_commit", drop_preloads)
    if stats.get("tripped"):
        raise TooSlow()
    out = summarize(per_month, titles)
    # Why a report can be empty (CR-02: "a clear 'no data because...'"): the
    # screen picks its sentence from these counts. Counts only - no figure.
    out["coverage"] = {"roster": roster_max, "punches": punches, "ratesSet": rated}
    return out


def _too(code: str, message: str) -> HTTPException:
    # 422, not 5xx: the browser retries a 5xx and shows "reconnecting".
    return HTTPException(status_code=422, detail={"code": code, "message": message})


@router.get("/people")
def compensation_people(from_: str = Query(alias="from"), to: str = Query(...),
                        _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    """Per employee for the months [from, to] (YYYY-MM, at most 12). A sync
    route on purpose: FastAPI runs it in the threadpool, so the payroll cards
    are never computed on the event loop."""
    months = month_list(from_, to)
    roster = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email != "").count()
    if roster * len(months) > A.COMP_MAX_PERSON_MONTHS:
        raise _too("too_large", f"{roster} people x {len(months)} months is more than this report builds at once "
                                f"({A.COMP_MAX_PERSON_MONTHS:,} person-months). Pick fewer months and run it again.")
    try:
        out = _people_sync(db, months, deadline=time.monotonic() + A.COMP_TIME_BUDGET_SEC)
    except TooSlow:
        db.rollback()
        raise _too("too_slow", f"Building {len(months)} months took longer than {A.COMP_TIME_BUDGET_SEC} seconds, so it "
                               "was stopped. Pick fewer months and run it again.") from None
    return {"from": f"{months[0]}-01", "to": month_end(months[-1]), "months": months, **out}


# ── The report from the ledger (10/27 call, items 11-14) ─────────────────────
_COSTS = ("cogs", "expense", "other_expense")
_INCOME = ("income", "revenue", "other_income")

# Overtime has its own line (Charmi, Teams 11/05/2026: "I do not see Overtime
# Payroll"): account 61909 and any "overtime" / "double time" wage account.
PAYROLL_LINES = ("bonus", "payroll", "overtime")
# Intacct's report keeps Other Benefits (every other cost line carrying the
# employee, item 12) as its own group after Payroll Taxes, outside Total
# Benefits: Valinda 2026 = 5,770.06 Benefits + 1,087.16 Other Benefits.
BENEFIT_LINES = ("k401", "health")
OTHER_LINES = ("otherBenefits",)
TAX_LINES = ("futa", "medicare", "socsec", "suta", "ett", "otherTaxes")
DEDUCTION_LINES = ("dedHealth", "ded401k", "dedOther")
WITHHELD_LINES = ("fedWh", "medicareWh", "socsecWh", "sdi", "stateWh")
COST_LINES = PAYROLL_LINES + BENEFIT_LINES + TAX_LINES + OTHER_LINES
EMPLOYEE_LINES = DEDUCTION_LINES + WITHHELD_LINES
LEDGER_LINES = COST_LINES + EMPLOYEE_LINES
# Parts of a line (the 12/17/2026 pass): sick and vacation are part of
# Payroll; fees, support and advances are what Other Benefits is made of.
PAYROLL_PARTS = ("sick", "vacation")
OTHER_PARTS = ("fees", "support", "advances")
PART_LINES = PAYROLL_PARTS + OTHER_PARTS + ("advancesGiven", "advancesRepaid")
# What only the payroll journal says: the gross it paid, what else rode the
# paycheck, and what it credited to Payroll Liability for the person.
PAYCHECK_LINES = ("pjGross", "paycheckOther", "netPayBooked")

# The accounts the payroll file posts to (payrollConvert.js DEFAULT_PAYROLL_MAPPING).
ACCOUNT_LINES = {
    "61908": "bonus",
    "61904": "payroll", "61905": "payroll", "61906": "payroll", "61907": "payroll", "61909": "overtime", "61910": "payroll",
    "61903": "health",
    "62101": "futa", "62102": "medicare", "62104": "socsec", "62105": "suta", "62106": "ett",
    "23801": "fedWh", "23804": "medicareWh", "23807": "socsecWh", "23806": "sdi", "23811": "stateWh",
    "23101": "ded401k", "23812": "dedOther", "23813": "dedHealth",
}
# The part of its line an account is, by number (the chart of 12/17/2026);
# any other account goes by its title (_part below).
ACCOUNT_PARTS = {
    "61906": "sick", "61907": "vacation",
    "61101": "fees", "61103": "fees", "61107": "fees", "61108": "fees", "61109": "fees", "50303": "fees",
    "63306": "advances",
}
# The employer-tax liabilities: the expense side of each is what counts.
NOT_PAY_ACCOUNTS = frozenset({"23802", "23803", "23805", "23808", "23810"})
# Net pay owed (payrollConvert.js DEFAULT_PAYROLL_SETTINGS.netPayAccount).
NET_PAY_ACCOUNTS = frozenset({"23700"})
# The journal the payroll file posts to (DEFAULT_PAYROLL_SETTINGS.journal).
PAYROLL_JOURNALS = ("PYRJ",)

# Whole words only: "Meals & Incidentals" is not dental, "Supervision Fees"
# not vision, "Water & Sewage" not a wage, "Suspension Repair" not a pension
# and "Bonus Depreciation" not a bonus (the 12/17/2026 review).
_PAY_TAX = re.compile(r"payroll tax|employer tax|\bfica\b|\bfuta\b|\bsuta\b|\bsui\b|\bmedicare\b|social security|unemployment|training tax|\bett\b", re.I)
_BONUS = re.compile(r"\bbonus(es)?\b(?!\s+depreciation)", re.I)
_K401 = re.compile(r"401\s*\(?k|\bretirement\b|\bpensions?\b", re.I)
_HEALTH = re.compile(r"\b(health(care)?|medical|dental|vision)\b", re.I)
_OVERTIME = re.compile(r"\bovertime\b|\bdouble\s*time\b", re.I)
_WAGE = re.compile(r"\bpayroll\b|\bsalar(y|ies|ied)\b|\bwages?\b|\bcommissions?\b|\bovertime\b|\bhourly\b|\bholiday pay\b|\bpto\b"
                   r"|\bvacation\b|\bsick\b", re.I)
# A wage word in the name of something that is not a wage: a contractor's
# account, the payroll service's bill, a broker's commission.
_NOT_WAGE = re.compile(r"contract|processing|\bfees?\b|\bservices?\b|leasing|broker|\bloan\b|real estate|\bparty\b", re.I)
_FEES = re.compile(r"professional (services|fees)|subcontract|\bconsult|contract labor|\bcontractors?\b", re.I)
_ADVANCE = re.compile(r"\badvances?\b", re.I)
_SICK = re.compile(r"\bsick\b", re.I)
_VACATION = re.compile(r"\bvacation\b|\bpto\b", re.I)
_NET_PAY = re.compile(r"net pay|payroll liabilit|(wages|salaries|payroll) payable|accrued (payroll|wages|salaries)", re.I)
# Balance-sheet sections where an employee's withholding can sit. A prepaid
# or a receivable is never the employee's side of pay.
_ASSET_OR_EQUITY = re.compile(r"asset|equity", re.I)


def _tax_line(title: str) -> str:
    for line, pat in (("futa", r"\bfuta\b|federal unemployment"), ("medicare", r"medicare"), ("socsec", r"social security|oasdi|\bfica\b"),
                      ("ett", r"training tax|\bett\b"), ("suta", r"\bsuta\b|\bsui\b|unemployment")):
        if re.search(pat, title, re.I):
            return line
    return "otherTaxes"


def _withheld_line(title: str) -> Optional[str]:
    """A liability account: the employee's side of pay, or None."""
    t = title or ""
    if re.search(r"compan|employer|net pay|prepaid|receivable", t, re.I):
        return None
    if re.search(r"federal|\bfit\b", t, re.I) and re.search(r"withh|income tax|\bfit\b", t, re.I):
        return "fedWh"
    for line, pat in (("medicareWh", r"medicare"), ("socsecWh", r"social security|oasdi"), ("sdi", r"\bsdi\b|disability"),
                      ("stateWh", r"withh|state income tax|\bsit\b")):
        if re.search(pat, t, re.I):
            return line
    if _K401.search(t):
        return "ded401k"
    if _HEALTH.search(t):
        return "dedHealth"
    if re.search(r"deduction|garnish|child support", t, re.I):
        return "dedOther"
    return None


def comp_line(section: str, account_no: str, title: str) -> Optional[str]:
    """The report line an employee's ledger line belongs to, or None when it is
    not compensation (LEDGER LINES above). Pure."""
    code = str(account_no or "").strip()
    if code in NOT_PAY_ACCOUNTS or code in NET_PAY_ACCOUNTS:
        return None
    if code in ACCOUNT_LINES:
        return ACCOUNT_LINES[code]
    t = title or ""
    if section in _COSTS:
        if code in ACCOUNT_PARTS:
            return "payroll" if ACCOUNT_PARTS[code] in PAYROLL_PARTS else "otherBenefits"
        if _PAY_TAX.search(t):
            return _tax_line(t)
        if _BONUS.search(t):
            return "bonus"
        if _OVERTIME.search(t):
            return "overtime"
        if _K401.search(t):
            return "k401"
        if _HEALTH.search(t):
            return "health"
        if _WAGE.search(t) and not _NOT_WAGE.search(t):
            return "payroll"
        return "otherBenefits"
    if not section or section in _INCOME or _ASSET_OR_EQUITY.search(section):
        return None
    return _withheld_line(t)


def comp_part(line: Optional[str], account_no: str, title: str) -> str:
    """The part of its line a cost account is: "sick" / "vacation" inside
    Payroll; "fees" (paid to the person), "advances" (owed back, never a
    cost) or "support" (spent in support of their work) inside Other
    Benefits; "" for every other line. Pure."""
    code = str(account_no or "").strip()
    t = title or ""
    if line == "payroll":
        if code in ACCOUNT_PARTS:
            return ACCOUNT_PARTS[code] if ACCOUNT_PARTS[code] in PAYROLL_PARTS else ""
        return "sick" if _SICK.search(t) else "vacation" if _VACATION.search(t) else ""
    if line == "otherBenefits":
        if code in ACCOUNT_PARTS:
            return ACCOUNT_PARTS[code] if ACCOUNT_PARTS[code] in OTHER_PARTS else "support"
        return "advances" if _ADVANCE.search(t) else "fees" if _FEES.search(t) else "support"
    return ""


def is_net_pay(section: str, account_no: str, title: str) -> bool:
    """The account the payroll journal credits a person's net pay to."""
    code = str(account_no or "").strip()
    if code in NET_PAY_ACCOUNTS:
        return True
    return bool(code not in ACCOUNT_LINES and code not in NOT_PAY_ACCOUNTS and section not in _COSTS and section not in _INCOME
                and section and not _ASSET_OR_EQUITY.search(section) and _NET_PAY.search(title or ""))


def employee_code(bucket) -> str:
    """The employee ID from "E-0084" or Intacct's "E-0084--Valinda Cranfill"."""
    return str(bucket or "").split("--")[0].strip()


def _add_account(accounts: dict, line: str, acct: str, title: str, side: str, amount: float, part: str = ""):
    rows = accounts.setdefault(line, [])
    hit = next((a for a in rows if a["account"] == acct and a["side"] == side), None)
    if hit:
        hit["amount"] = _r2(hit["amount"] + amount)
    else:
        rows.append({"account": acct, "title": title, "side": side, "amount": amount, **({"part": part} if part else {})})


def _own_name(bucket, labels: dict) -> str:
    b = str(bucket or "")
    own = b.split("--", 1)[1] if "--" in b else ""   # "E-0084--Valinda Cranfill"
    return str(labels.get(bucket) or labels.get(employee_code(bucket)) or own).strip()


def ledger_people(rows: list[dict], labels: dict) -> dict[str, dict]:
    """Buckets by employee (one row per account per employee) -> per employee
    code: the name the ledger knows, each COST line's amount, the parts of
    Payroll and Other Benefits (comp_part) and the accounts behind each line
    ({account, title, side, amount, part}; side "d" = only the debits - the
    company's health premium). The employee's side of pay is not read here
    (paycheck_people). Lines with no employee are left out. Pure."""
    out: dict[str, dict] = {}
    for r in rows or []:
        code = employee_code(r.get("bucket"))
        if not code:
            continue
        acct = str(r.get("account_no") or "").strip()
        title = r.get("title") or ""
        line = "bonus" if r.get("memoBonus") else comp_line(r.get("section") or "", acct, title)
        if line not in COST_LINES:
            continue
        debit, credit = _r2(r.get("debit")), _r2(r.get("credit"))
        # The company's premium is the debit (the credit is the employee's share, off the paycheck).
        side, amt = ("d", debit) if line == "health" else ("", _r2(debit - credit))
        side = "b" if r.get("memoBonus") else "n" if r.get("memoMoved") else side
        part = "" if r.get("memoBonus") else comp_part(line, acct, title)
        p = out.setdefault(code, {"code": code, "name": _own_name(r.get("bucket"), labels), "lines": {}, "accounts": {}})
        adds = [(line, amt)] + ([(part, amt)] if part else [])
        if part == "advances":
            adds += [("advancesGiven", debit), ("advancesRepaid", credit)]
        for key, v in adds:
            if v:
                p["lines"][key] = _r2(p["lines"].get(key, 0) + v)
        if amt:
            _add_account(p["accounts"], line, acct, title, side, amt, part)
    return out


def paycheck_people(rows: list[dict], labels: dict) -> dict[str, dict]:
    """The PAYROLL JOURNAL's buckets by employee -> per employee code, the
    employee's side of pay: the gross the journal paid (pjGross), what was
    deducted and withheld (negative, as they come off the pay), whatever else
    rode the paycheck on a cost account (paycheckOther: an advance repaid is
    negative, a reimbursement paid with the wages positive) and what the
    journal credited to Payroll Liability for the person (netPayBooked). The
    company's benefits and payroll taxes in the same journal are not the
    employee's side and are left to ledger_people. Pure."""
    out: dict[str, dict] = {}
    for r in rows or []:
        code = employee_code(r.get("bucket"))
        if not code:
            continue
        section = r.get("section") or ""
        acct = str(r.get("account_no") or "").strip()
        title = r.get("title") or ""
        debit, credit = _r2(r.get("debit")), _r2(r.get("credit"))
        side = ""
        if is_net_pay(section, acct, title):
            key, amt = "netPayBooked", _r2(credit - debit)
        else:
            line = comp_line(section, acct, title)
            if line in PAYROLL_LINES:
                key, amt = "pjGross", _r2(debit - credit)
            elif line == "health":
                key, side, amt = "dedHealth", "c", -credit
            elif line == "otherBenefits":
                key, amt = "paycheckOther", _r2(debit - credit)
            elif line in EMPLOYEE_LINES:
                key, amt = line, _r2(debit - credit)
            else:
                continue
        p = out.setdefault(code, {"code": code, "name": _own_name(r.get("bucket"), labels), "lines": {}, "accounts": {}})
        if amt:
            p["lines"][key] = _r2(p["lines"].get(key, 0) + amt)
            if key != "pjGross":
                _add_account(p["accounts"], key, acct, title, side, amt)
    return out


def with_totals(lines: dict, workers_comp: float = 0.0, paycheck: Optional[bool] = None) -> dict:
    """Every line, Intacct's totals and the one place the 12/17/2026 sums are
    worked out (paid / onTop / support / allIn; advances beside them, never in
    them). Deductions and taxes withheld are negative (taken out of pay).
    `paycheck` = whether the payroll journal carried lines for the person in
    this period: without them Net Pay is None when there was payroll (not
    known), 0 when there was none. Pure."""
    v = {k: _r2(lines.get(k)) for k in LEDGER_LINES + PART_LINES + PAYCHECK_LINES}
    v["workersComp"] = _r2(workers_comp)
    v["regular"] = _r2(v["payroll"] - v["sick"] - v["vacation"])
    v["totalPayroll"] = _r2(sum(v[k] for k in PAYROLL_LINES))
    v["totalBenefits"] = _r2(sum(v[k] for k in BENEFIT_LINES))
    v["totalTaxes"] = _r2(sum(v[k] for k in TAX_LINES))
    v["totalEmployer"] = _r2(v["totalPayroll"] + v["totalBenefits"] + v["totalTaxes"] + v["otherBenefits"] + v["workersComp"])
    v["paid"] = _r2(v["totalPayroll"] + v["fees"])
    v["onTop"] = _r2(v["totalBenefits"] + v["totalTaxes"] + v["workersComp"])
    v["allIn"] = _r2(v["paid"] + v["onTop"] + v["support"])
    v["totalDeductions"] = _r2(sum(v[k] for k in DEDUCTION_LINES))
    v["totalWithheld"] = _r2(sum(v[k] for k in WITHHELD_LINES))
    v["netPayGap"] = 0.0
    if paycheck:
        v["netPay"] = _r2(v["pjGross"] + v["totalDeductions"] + v["totalWithheld"] + v["paycheckOther"])
        v["netPayGap"] = _r2(v["netPayBooked"] - v["netPay"])
    else:
        v["netPay"] = None if v["totalPayroll"] else 0.0
    return v


def has_activity(v: dict) -> bool:
    return any(x for x in v.values() if isinstance(x, (int, float)))


def rate_in_force(entries: list[tuple], year: int) -> Optional[tuple]:
    """(rate %, the year it is from) for `year` - the latest year on or before
    it, the newest entry for that year - or None. `entries` = [(effective_year,
    rate_pct, set_at[, class_code])] - a class code rides along as a third item. Pure."""
    best = None
    for y, rate, at, *rest in entries or []:
        if y <= year and (best is None or (y, at or "") > (best[0], best[2] or "")):
            best = (y, rate, at, *rest)
    return (best[1], best[0], *best[3:]) if best else None


def year_slices(months: list[str]) -> list[tuple[int, str, str]]:
    """[(year, first day, last day)] - the months split where a new year starts
    (workers' comp takes the rate in force each year)."""
    out: list[tuple[int, str, str]] = []
    for m in months:
        y = int(m[:4])
        if out and out[-1][0] == y:
            out[-1] = (y, out[-1][1], month_end(m))
        else:
            out.append((y, f"{m}-01", month_end(m)))
    return out


def _blank() -> dict:
    return {"lines": {}, "accounts": {}, "gross": [], "pj": False}


def _fold(t: dict, p: dict):
    for k, amt in p["lines"].items():
        t["lines"][k] = _r2(t["lines"].get(k, 0) + amt)
    for k, accts in p["accounts"].items():
        for a in accts:
            _add_account(t["accounts"], k, a["account"], a["title"], a["side"], a["amount"], a.get("part", ""))


def workers_comp(grosses: list, entries: list) -> list[dict]:
    """[(year, gross)] at the rate in force each year -> the worked-out lines."""
    out = []
    for year, gross in grosses:
        hit = rate_in_force(entries or [], year)
        if hit and gross:
            out.append({"year": year, "ratePct": hit[0], "rateYear": hit[1], "gross": gross, "amount": _r2(gross * hit[0] / 100),
                        **({"classCode": hit[2]} if len(hit) > 2 and hit[2] else {})})
    return out


def build_report(slices: list[tuple], rates: dict, people: dict) -> list[dict]:
    """`slices` = [(period "cur" | "prior", year, buckets answer[, the payroll
    journal's buckets answer or None when it could not be read])], `rates` =
    employee code -> [(effective_year, rate_pct, set_at)], `people` = employee
    code -> the Nexus People record. One row per employee with something in
    EITHER period (`priorOnly` when only in the prior one, so the prior total
    is like for like): both periods' lines with totals, the accounts behind
    each line and the workers' comp worked out per year - at the rate of the
    person the ledger NAMES (a code that People gives to somebody else prices
    nothing). Pure."""
    per: dict[str, dict] = {}
    # A period whose payroll-journal read failed for any of its years: Net
    # Pay from the years that did answer would be part of the period shown
    # as all of it, so it is not known.
    pj_failed = {key for key, _year, _data, *rest in slices if rest and rest[0] is None}

    def entry(code: str, name: str) -> dict:
        e = per.setdefault(code.upper(), {"code": code, "name": "", "cur": _blank(), "prior": _blank()})
        e["name"] = e["name"] or name
        return e

    for key, year, data, *rest in slices:
        for code, p in ledger_people(data.get("rows") or [], data.get("labels") or {}).items():
            t = entry(code, p["name"])[key]
            _fold(t, p)
            t["gross"].append((year, _r2(sum(p["lines"].get(k, 0) for k in PAYROLL_LINES))))
        pj = rest[0] if rest else None
        for code, p in paycheck_people((pj or {}).get("rows") or [], (pj or {}).get("labels") or {}).items():
            t = entry(code, p["name"])[key]
            _fold(t, p)
            t["pj"] = True
    rows = []
    for code_u, e in per.items():
        info = match_person(people, code_u, e["name"])
        entries = [] if info.get("mismatch") else rates.get(code_u) or []
        wc = {k: workers_comp(e[k]["gross"], entries) for k in ("cur", "prior")}
        cur, prior = (with_totals(e[k]["lines"], sum(w["amount"] for w in wc[k]), e[k]["pj"] and k not in pj_failed) for k in ("cur", "prior"))
        if not has_activity(cur) and not has_activity(prior):
            continue
        rows.append({
            "code": e["code"], "name": info.get("name") or e["name"] or e["code"], "email": info.get("email") or "",
            "company": info.get("company") or "", "companyName": info.get("companyName") or "",
            "department": info.get("department") or "", "title": info.get("title") or "", "inPeople": bool(info.get("email") or info.get("name")),
            "active": info.get("active", True), "leftOn": info.get("leftOn") or "", "nameMismatch": info.get("mismatch") or "",
            "hasRate": bool(entries), "priorOnly": not has_activity(cur),
            "cur": cur, "prior": prior,
            "accounts": {"cur": e["cur"]["accounts"], "prior": e["prior"]["accounts"]},
            "workersComp": wc,
        })
    rows.sort(key=lambda r: (r["companyName"].lower(), r["department"].lower(), r["name"].lower()))
    return rows


def _name_key(s: str) -> str:
    """'Shah, Nishita', 'E-0047--Nishita Shah' and 'nishita  shah' -> 'nishita shah'."""
    s = str(s or "")
    if "--" in s:
        s = s.split("--", 1)[1]
    s = " ".join(s.split())
    if s.count(",") == 1:
        last, _, first = s.partition(",")
        s = f"{first} {last}"
    return " ".join(re.sub(r"[^\w ]", "", s.lower()).split())


def _same_person(a: str, b: str) -> bool:
    """Loose on purpose (a middle name, a nickname's surname): the first and
    last words of the shorter name both appear in the longer one."""
    ka, kb = _name_key(a).split(), _name_key(b).split()
    if not ka or not kb:
        return True
    short, long_ = (ka, kb) if len(ka) <= len(kb) else (kb, ka)

    def has(w: str) -> bool:   # "c" stands for "cranfill" ("Valinda C." on the ledger)
        return any(x == w or (len(w) == 1 and x.startswith(w)) or (len(x) == 1 and w.startswith(x)) for x in long_)
    return has(short[0]) and has(short[-1])


def match_person(people: dict, code_u: str, ledger_name: str) -> dict:
    """The People record for a ledger employee. By employee code, unless the
    ledger names somebody else (11/05/2026: Intacct's E-0047 carried Charmi's
    email, so the code sync gave Charmi Nishita's code and the report showed
    Nishita's pay under Charmi's name and photo) - then the ledger's own name
    stands, with no photo, and the row says why. With no code match, an exact
    name that only one person in People has (photos for people whose People
    record has no Intacct code yet). Pure."""
    by_code = people.get(code_u)
    if by_code:
        if ledger_name and not _same_person(by_code.get("name") or "", ledger_name):
            return {"mismatch": by_code.get("name") or ""}
        return by_code
    key = _name_key(ledger_name)
    hits = (people.get("__by_name__") or {}).get(key) or []
    # A rehire: two People rows, one name AND one work email - the one working
    # here now. Two people who only share a name are no guess.
    if key and len(hits) > 1 and all(h.get("email") for h in hits) and len({h["email"] for h in hits}) == 1:
        hits = [h for h in hits if h.get("active")]
    return hits[0] if key and len(hits) == 1 else {}


def left_on(status: str, log) -> str:
    """The last day (YYYY-MM-DD) of someone marked Left in People: the newest
    status change to it (the log is newest first). '' for anybody else. Pure."""
    if (status or "") != "offboarded":
        return ""
    entry = next((x for x in log or [] if isinstance(x, dict) and x.get("to") == "offboarded"), {})
    return _day(entry.get("effectiveDate"))


def _people_and_rates() -> tuple[dict, dict]:
    """Nexus People by employee code (the Intacct employee ID - Valinda
    Cranfill is E-0084 in both), and the workers' comp rates by the same code.
    Its own session: called through asyncio.to_thread."""
    db = database.SessionLocal()
    try:
        companies = {c.id: c.name or "" for c in db.query(models.HrEntity).all()}
        people, ids, by_name = {}, {}, {}
        # An active record wins over an old one with the same code. Removed
        # people count too (11/05/2026: Anthony Bell and Ricky Cotton were
        # removed from People but still on the ledger) - as inactive, so
        # Show Inactive Employees decides whether they show.
        everyone = db.query(models.NexusEmployee).execution_options(include_deleted=True).all()
        for e in sorted(everyone, key=lambda e: ((e.status or "active") in ("active", "onboarding") and not (e.deleted_at or ""))):
            info = {"name": (e.display_name or f"{e.first_name or ''} {e.last_name or ''}").strip(), "email": (e.work_email or "").lower(),
                    "company": e.company or "", "companyName": companies.get(e.company or "", ""),
                    "department": e.department or "", "title": e.job_title or e.designation or "",
                    # Someone still onboarding works here (the 12/17/2026 review: they read as inactive).
                    "active": (e.status or "active") in ("active", "onboarding") and not (e.deleted_at or ""),
                    "leftOn": left_on(e.status, e.status_log)}
            for k in {_name_key(info["name"]), _name_key(f"{e.first_name or ''} {e.last_name or ''}")} - {""}:
                by_name.setdefault(k, []).append(info)
            code = (e.employee_code or "").strip().upper()
            if not code:
                continue
            ids[e.id] = code
            people[code] = info
        people["__by_name__"] = by_name
        rates: dict[str, list] = {}
        for r in db.query(models.WorkersCompRate).all():
            code = ids.get(r.employee_id)
            if code and r.rate_pct is not None:
                rates.setdefault(code, []).append((int(r.effective_year), float(r.rate_pct), r.set_at or "", r.class_code or ""))
        return people, rates
    finally:
        db.close()


def _year_back(month: str) -> str:
    return f"{int(month[:4]) - 1:04d}{month[4:]}"


def _day_year_back(day: str) -> str:
    """The same day a year before (02/29 -> 02/28)."""
    d = date.fromisoformat(day)
    try:
        return d.replace(year=d.year - 1).isoformat()
    except ValueError:
        return d.replace(year=d.year - 1, day=28).isoformat()


def pacific_today() -> str:
    from company_time import PACIFIC
    return datetime.now(PACIFIC).date().isoformat()


def like_for_like(months: list[str], today: str) -> tuple[list, list, str, str]:
    """(current slices, prior slices, through, prior through) - each slice
    (year, first day, last day). A period that has not ended is read through
    `today` and its prior period through the same day a year before, so a
    year in progress is never set against a whole year. Pure."""
    end = month_end(months[-1])
    through = min(end, today)
    prior_months = [_year_back(m) for m in months]
    prior_through = _day_year_back(through) if through < end else month_end(prior_months[-1])

    def cut(slices, cap):
        return [(y, f, min(t, cap)) for (y, f, t) in slices if f <= cap]
    return cut(year_slices(months), through), cut(year_slices(prior_months), prior_through), through, prior_through


# ── Reading the ledger inside its time limit (Neil, 12/22/2026) ──────────────
# "It keeps bugging out by saying there's too many ledger lines to finish in
# time". The accounting database stops a statement at 8 seconds. This report
# sent its four reads at the same moment, each adding up EVERY ledger line of
# the year only to leave out the ones with no employee, and they slowed each
# other past the limit (all four canceled together). Now:
#   - a read asks for the lines that carry an employee (every code on the
#     ledger), measured at under half the time for the same rows;
#   - LEDGER_READS of them run at once, the rest wait their turn;
#   - a read the ledger still stops is asked again as two halves of its dates,
#     and the halves are added up - the figures are sums, so nothing changes.
LEDGER_READS = 2
MAX_SPLITS = 2                  # a year in at most four quarters
MAX_FILTER_CODES = 600          # they travel in the address
LEDGER_BUSY = "The ledger is busy and did not answer in time. Wait a moment, then press Retry."
_READ_SEM: dict[int, asyncio.Semaphore] = {}   # one per event loop (accounting_loans._sem)


def _read_sem() -> asyncio.Semaphore:
    key = id(asyncio.get_running_loop())
    if key not in _READ_SEM:
        _READ_SEM.clear()
        _READ_SEM[key] = asyncio.Semaphore(LEDGER_READS)
    return _READ_SEM[key]


async def _ledger_codes() -> str:
    """Every employee code on the ledger, for the `employee` filter. '' (no
    filter: slower, the same figures) when the list cannot be read or cannot
    travel - a code left out would be a person left out."""
    try:
        data = await accounting._acct_get("/api/internal/reports/dimensions", {"kind": "employee"})
    except (HTTPException, httpx.HTTPError):
        return ""
    codes = [str(v.get("code") or "") for v in data.get("values") or []]
    if not codes or len(codes) > MAX_FILTER_CODES or any(not c.strip() or c != c.strip() or "," in c for c in codes):
        return ""
    return ",".join(sorted(codes))


def halves(f: str, t: str) -> Optional[tuple]:
    """((from, to), (from, to)) - the dates cut in two, or None for one day. Pure."""
    a, b = date.fromisoformat(f), date.fromisoformat(t)
    if a >= b:
        return None
    mid = a + (b - a) // 2
    return (f, mid.isoformat()), ((mid + timedelta(days=1)).isoformat(), t)


def add_buckets(first: dict, second: dict) -> dict:
    """Two buckets answers for two stretches of dates -> the one answer for
    both: debits and credits summed per account and bucket. Pure."""
    rows: dict[tuple, dict] = {}
    for r in [*(first.get("rows") or []), *(second.get("rows") or [])]:
        key = (r.get("account_no"), r.get("bucket"))
        if key in rows:
            rows[key]["debit"] = _r2(_r2(rows[key].get("debit")) + _r2(r.get("debit")))
            rows[key]["credit"] = _r2(_r2(rows[key].get("credit")) + _r2(r.get("credit")))
        else:
            rows[key] = dict(r)
    return {**first, "to": second.get("to"), "rows": list(rows.values()), "labels": {**(first.get("labels") or {}), **(second.get("labels") or {})}}


async def _in_time(params: dict, splits: int = MAX_SPLITS) -> dict:
    try:
        async with _read_sem():
            return await accounting._acct_get("/api/internal/reports/buckets", params)
    except accounting.UpstreamError as e:
        if not e.timed_out:
            raise
    return await in_halves(params, splits)


async def in_halves(params: dict, splits: int = MAX_SPLITS) -> dict:
    """A buckets read the ledger stopped, asked again as two halves of its dates."""
    cut = halves(params["from"], params["to"]) if splits else None
    if not cut:
        raise HTTPException(status_code=424, detail=LEDGER_BUSY)
    one, two = await asyncio.gather(*[_in_time({**params, "from": f, "to": t}, splits - 1) for f, t in cut])
    return add_buckets(one, two)


async def _buckets(scope_loc, f: str, t: str, by: str, payroll: bool = False, employee: str = "") -> dict:
    """`employee`: one code, or several with commas; '' = every line."""
    location, locs = scope_loc
    params = {"from": f, "to": t, "by": by, "location": location, "locations": locs}
    if employee:
        params["employee"] = employee
    if payroll:
        params["journals"] = ",".join(PAYROLL_JOURNALS)
    return await _in_time(params)


# ── A bonus said in the memo (Neil, 12/23/2026: "if you find the word bonus in
# the memo as it relates to an employee it should count as a bonus too and not
# part of their main pay") ─────────────────────────────────────────────────
# Production then: holiday bonuses booked as Professional Services (61101 /
# 61107 / 61108), and others on Vacation Leave and Office Expenses. A line carrying an
# employee whose memo says bonus (_BONUS: never "Bonus Depreciation") leaves
# pay, fees or support for the Bonus line; employer taxes, 401(k), health and
# advances stay where they are. The moved part of an account is side "b", what
# is left of it side "n", so a figure's drill-down lists exactly its lines.
MEMO_BONUS_FROM = ("payroll", "overtime", "otherBenefits")
MEMO_BONUS_PAGES = 10
TOO_MANY_BONUS_LINES = ("More ledger lines say bonus in their memo than the report reads at once, so it was stopped rather "
                        "than show pay that may hold bonuses. Pick fewer months and run it again.")


def _bucket_key(bucket, by: str) -> str:
    b = str(bucket or "").strip()
    return employee_code(b).upper() if by == "employee" else b[:7] if by == "month" else b


def _line_key(x: dict, by: str) -> str:
    if by == "employee":
        return str(x.get("employee_id") or "").strip().upper()
    if by == "month":
        return str(x.get("entry_date") or "")[:7]
    return str(x.get("vendor_id") or "").strip()


def move_memo_bonuses(answer: dict, lines: list, by: str) -> dict:
    """A buckets answer (by employee, month or vendor) with each ledger line in
    `lines` whose memo says bonus taken off its account's row and put on a row
    of its own marked `memoBonus` (the row it left is marked `memoMoved`).
    Only lines of a cost account that is pay, overtime or Other Benefits (not
    an advance) move. Pure."""
    rows = [dict(r) for r in (answer or {}).get("rows") or []]
    added: dict[tuple, dict] = {}
    for x in lines or []:
        key, acct = _line_key(x, by), str(x.get("gl_code") or "").strip()
        if not key or not acct or not _BONUS.search(x.get("memo") or ""):
            continue
        r = next((r for r in rows if str(r.get("account_no") or "").strip() == acct and _bucket_key(r.get("bucket"), by) == key), None)
        if r is None:
            continue
        line = comp_line(r.get("section") or "", acct, r.get("title") or "")
        if line not in MEMO_BONUS_FROM or comp_part(line, acct, r.get("title") or "") == "advances":
            continue
        d, c = _r2(x.get("debit")), _r2(x.get("credit"))
        r["debit"], r["credit"], r["memoMoved"] = _r2(_r2(r.get("debit")) - d), _r2(_r2(r.get("credit")) - c), True
        b = added.setdefault((acct, r.get("bucket")), {**{k: v for k, v in r.items() if k != "memoMoved"}, "debit": 0.0, "credit": 0.0, "memoBonus": True})
        b["debit"], b["credit"] = _r2(b["debit"] + d), _r2(b["credit"] + c)
    return {**(answer or {}), "rows": rows + list(added.values())}


def in_dates(lines: list, f: str, t: str) -> list:
    return [x for x in lines or [] if f <= str(x.get("entry_date") or "")[:10] <= t]


async def _memo_bonus_lines(scope_loc, f: str, t: str, employee: str = "") -> list:
    """Every ledger line between two dates whose memo says bonus (one employee
    code, several with commas, or '' for all). Refused (424) past
    MEMO_BONUS_PAGES pages rather than leaving some out."""
    location, locs = scope_loc
    out: list = []
    for page in range(MEMO_BONUS_PAGES):
        params = {"q": "bonus", "cols": json.dumps({"memo": "bonus"}), "from": f, "to": t, "location": location, "locations": locs,
                  "offset": page * DRILL_PAGE, "limit": DRILL_PAGE, **({"employee": employee} if employee else {})}
        async with _read_sem():
            data = await accounting._acct_get("/api/internal/search", params)
        got = data.get("rows") or []
        out += got
        if not got or len(out) >= int(data.get("total") or 0):
            return out
    raise HTTPException(status_code=424, detail=TOO_MANY_BONUS_LINES)


def _or_none(answer):
    """A read gathered with return_exceptions: its answer, or None when it failed."""
    return None if isinstance(answer, BaseException) else answer


@router.get("/report")
async def compensation_report(from_: str = Query(alias="from"), to: str = Query(...),
                              scope: dict = Depends(comp_scope), _su: dict = Depends(require_stepup)):
    """Intacct's Employee Compensation Report for every employee on the ledger:
    the months [from, to] (YYYY-MM, at most 12) and the same months a year
    before, like for like (like_for_like). Per calendar year in each period:
    one buckets read of every journal for what the person cost and one of the
    payroll journal for their side of pay (_in_time). A payroll-journal
    read that fails leaves Net Pay not known (`paycheckRead` false) - the
    cost side still shows."""
    months = month_list(from_, to)
    cur, prior, through, prior_through = like_for_like(months, pacific_today())
    slices = [("cur", *x) for x in cur] + [("prior", *x) for x in prior]
    where = await _limit(scope, None, None)
    codes = await _ledger_codes()
    answers = await asyncio.gather(
        *[_buckets(where, f, t, "employee", employee=codes) for (_k, _y, f, t) in slices],
        *[_buckets(where, f, t, "employee", payroll=True, employee=codes) for (_k, _y, f, t) in slices],
        _memo_bonus_lines(where, min(s[2] for s in slices), max(s[3] for s in slices), codes), return_exceptions=True)
    full, pj, memo = answers[:len(slices)], [_or_none(a) for a in answers[len(slices):-1]], answers[-1]
    for a in [*full, memo]:
        if isinstance(a, BaseException):
            raise a
    full = [move_memo_bonuses(a, in_dates(memo, f, t), "employee") for a, (_k, _y, f, t) in zip(full, slices)]
    people, rates = await asyncio.to_thread(_people_and_rates)
    rows = build_report([(k, y, a, j) for (k, y, _f, _t), a, j in zip(slices, full, pj)], rates, people)
    prior_first = f"{_year_back(months[0])}-01"
    return {"from": f"{months[0]}-01", "to": month_end(months[-1]), "through": through, "months": months,
            "prior": {"from": prior_first, "to": month_end(_year_back(months[-1])), "through": prior_through}, "people": rows,
            "paycheckRead": all(j is not None for j in pj), "payrollJournals": list(PAYROLL_JOURNALS),
            "notInPeople": sum(1 for r in rows if not r["inPeople"] and not r["priorOnly"])}


# ── One person (Neil, 12/17/2026) ────────────────────────────────────────────
# "See an individual employee in a very clear manner ... everything as it
# relates to our relationship financially": the same lines, for one employee
# code, by year since the first one the ledger has, by month for the period,
# and by vendor for what was paid through somebody else - plus what People
# and the other modules hold open with them. The ledger reads take the
# accounting app's own `employee` filter (the one Reports uses).
FIRST_LEDGER_DAY = "1990-01-01"


def by_period(full: dict, pj: Optional[dict], entries: list) -> list[dict]:
    """Buckets by year or month for ONE employee -> [{key, values, accounts,
    workersComp}], oldest first. Pure."""
    per: dict[str, dict] = {}
    for key, p in ledger_people(full.get("rows") or [], {}).items():
        t = per.setdefault(key, _blank())
        _fold(t, p)
        t["gross"].append((int(key[:4]), _r2(sum(p["lines"].get(k, 0) for k in PAYROLL_LINES))))
    for key, p in paycheck_people((pj or {}).get("rows") or [], {}).items():
        t = per.setdefault(key, _blank())
        _fold(t, p)
        t["pj"] = True
    out = []
    for key in sorted(per):
        t = per[key]
        wc = workers_comp(t["gross"], entries)
        v = with_totals(t["lines"], sum(w["amount"] for w in wc), t["pj"])
        if has_activity(v):
            out.append({"key": key, "values": v, "accounts": t["accounts"], "workersComp": wc})
    return out


def by_vendor(answer: dict) -> list[dict]:
    """Buckets by vendor for ONE employee -> what was paid THROUGH each vendor
    on the accounts that are fees, support or advances: [{vendor, name, part,
    amount, accounts}], the largest first. A line with no vendor is left out
    (it is on the person's own lines). Pure."""
    labels = answer.get("labels") or {}
    out: dict[tuple, dict] = {}
    for r in answer.get("rows") or []:
        vendor = str(r.get("bucket") or "").strip()
        acct = str(r.get("account_no") or "").strip()
        title = r.get("title") or ""
        line = comp_line(r.get("section") or "", acct, title)
        part = comp_part(line, acct, title)
        amt = _r2(_r2(r.get("debit")) - _r2(r.get("credit")))
        if not vendor or part not in OTHER_PARTS or not amt or r.get("memoBonus"):
            continue
        v = out.setdefault((vendor, part), {"vendor": vendor, "name": str(labels.get(vendor) or vendor), "part": part, "amount": 0.0, "accounts": []})
        v["amount"] = _r2(v["amount"] + amt)
        v["accounts"].append({"account": acct, "title": title, "side": "n" if r.get("memoMoved") else "", "amount": amt, "part": part})
    return sorted(out.values(), key=lambda v: -abs(v["amount"]))


def _open_with(db: Session, email: str) -> tuple[dict, list]:
    """What Nexus holds open with one person, each from its own module, and
    the sources that could not be read. Shown beside the figures, never added
    to them (Neil, 12/17/2026: for whoever opens this report, no new grant).
    No figure is logged."""
    out: dict = {"bonuses": [], "advances": [], "leave": None, "reimbursements": [], "equipment": []}
    failed: list[str] = []
    if not email:
        return out, failed

    def read(name: str, fn):
        try:
            out[name] = fn()
        except Exception:   # one module that cannot be read never takes the page down
            db.rollback()
            failed.append(name)

    def bonuses():
        names = {}
        rows = (db.query(models.TimecardBonus).filter(models.TimecardBonus.employee_email == email, models.TimecardBonus.removed_at == "")
                .order_by(models.TimecardBonus.date.desc()).all())
        for r in rows:
            by = (r.created_by or "").lower()
            if by and by not in names:
                e = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == by).first()
                names[by] = (e.display_name or f"{e.first_name or ''} {e.last_name or ''}").strip() if e else by
        return [{"date": r.date or "", "description": r.description or "", "amount": _r2(r.amount), "by": names.get((r.created_by or "").lower(), "")}
                for r in rows]

    def advances():
        import salary_advance
        return [{"amount": a["amount"], "currency": a["currency"], "repaid": a["repaid"], "balance": a["balance"], "paidOn": a["paidOn"]}
                for a in salary_advance.outstanding(db, email)]

    def leave():
        import leave_balances
        b = leave_balances.balances(db, email)
        if not b.get("live"):
            return None
        return {k: round(float((b.get(k) or {}).get("available") or 0), 2) for k in ("vacation", "sick")}

    def reimbursements():
        rows = (db.query(models.ExpenseReimbursement)
                .filter(models.ExpenseReimbursement.employee_email == email,
                        models.ExpenseReimbursement.status.in_(("submitted", "approver_approved", "hr_approved"))).all())
        return [{"item": r.item or "", "amount": _r2(r.amount), "currency": r.currency or "USD", "status": r.status, "date": r.purchase_date or ""}
                for r in rows]

    def equipment():
        rows = (db.query(models.Item).filter(models.Item.assigned_to_email == email, models.Item.status == "permanently_assigned").all())
        return [{"name": i.name or "", "type": i.item_type or "", "value": _r2(i.asset_value), "since": (i.assigned_at or "")[:10]}
                for i in sorted(rows, key=lambda i: -(i.asset_value or 0))]

    for name, fn in (("bonuses", bonuses), ("advances", advances), ("leave", leave), ("reimbursements", reimbursements), ("equipment", equipment)):
        read(name, fn)
    return out, failed


def _person_side(code_u: str, ledger_name: str) -> tuple[dict, list, dict, list]:
    """(the People record, the workers' comp rates, what is open with them,
    the sources that failed). Its own session: called through to_thread."""
    people, rates = _people_and_rates()
    info = match_person(people, code_u, ledger_name)
    entries = [] if info.get("mismatch") else rates.get(code_u) or []
    db = database.SessionLocal()
    try:
        held, failed = _open_with(db, info.get("email") or "")
    finally:
        db.close()
    return info, entries, held, failed


NOT_ONE_PERSON = ("The ledger answered with more than this one employee's lines, so nothing is shown rather than "
                  "somebody else's figures. Run it again; if it says this again, tell IT.")


def only_them(answer: dict, code: str):
    """Refuse (424) unless a by-employee read is this employee's alone: every
    bucket of it is this code. Never show a sum that might be everybody's."""
    if any(employee_code(r.get("bucket")).upper() != code.upper() for r in answer.get("rows") or []):
        raise HTTPException(status_code=424, detail=NOT_ONE_PERSON)


def as_years(reads: list[tuple], code: str) -> dict:
    """[(year, that year's by-employee buckets for ONE employee)] -> the one
    answer by year (bucket YYYY-01-01) by_period takes, each checked to be
    this employee's alone. Pure."""
    rows, labels = [], {}
    for y, a in reads:
        only_them(a, code)
        rows += [{**r, "bucket": f"{y}-01-01"} for r in a.get("rows") or []]
        labels.update(a.get("labels") or {})
    return {"rows": rows, "labels": labels}


async def _ledger_years(scope_loc, code: str, today: str) -> list[tuple[int, str, str]]:
    """The calendar years to read for one employee, [(year, first day, last
    day)], from their first line on the ledger through today. Every year at
    once took the ledger 15 seconds against its limit of 8 (12/22/2026), so
    each is its own read. The search lists the newest line first: its last
    line is the first one posted."""
    location, locs = scope_loc

    async def ask(offset: int) -> dict:
        async with _read_sem():
            return await accounting._acct_get("/api/internal/search", {"employee": code, "location": location, "locations": locs, "offset": offset, "limit": 1})
    first = FIRST_LEDGER_DAY
    try:
        newest = await ask(0)
        total = int(newest.get("total") or 0)
        if not total:
            return []
        oldest = (await ask(total - 1)).get("rows") if total > 1 else newest.get("rows")
        first = date.fromisoformat(str((oldest or [{}])[0].get("entry_date") or "")[:10]).isoformat()
    except (HTTPException, httpx.HTTPError, ValueError):
        pass        # not known: read from the first year the books could have
    return [(y, f"{y}-01-01", min(f"{y}-12-31", today)) for y in range(int(first[:4]), int(today[:4]) + 1)]


@router.get("/person")
async def compensation_person(code: str = Query(...), from_: str = Query(alias="from"), to: str = Query(...),
                              scope: dict = Depends(comp_scope), _su: dict = Depends(require_stepup)):
    """Everything the ledger carries for ONE employee code: by year since the
    first year on the books, by month for the months [from, to] and by vendor
    for the same months - each with the accounts behind it, so every posted
    figure opens its lines - and what Nexus holds open with the person."""
    code = code.strip()
    if not _EMP.match(code):
        raise HTTPException(status_code=400, detail="code must be an employee ID")
    months = month_list(from_, to)
    today = pacific_today()
    first, through = f"{months[0]}-01", min(month_end(months[-1]), today)
    where = await _limit(scope, None, None)
    period = first <= through
    years_on = await _ledger_years(where, code, today)
    n = len(years_on)
    reads = [_buckets(where, f, t, "employee", employee=code) for _y, f, t in years_on]
    reads += [_buckets(where, f, t, "employee", payroll=True, employee=code) for _y, f, t in years_on]
    if period:
        reads += [_buckets(where, first, through, "month", employee=code),
                  _buckets(where, first, through, "month", payroll=True, employee=code),
                  _buckets(where, first, through, "vendor", employee=code)]
    spans = [(f, t) for _y, f, t in years_on] + ([(first, through)] if period else [])
    if spans:
        reads.append(_memo_bonus_lines(where, min(f for f, _t in spans), max(t for _f, t in spans), code))
    answers = await asyncio.gather(*reads, return_exceptions=True)
    memo = answers.pop() if spans else []
    for a in [*answers[:n], memo]:
        if isinstance(a, BaseException):
            raise a
    keys = [y for y, _f, _t in years_on]
    years = as_years([(y, move_memo_bonuses(a, in_dates(memo, f, t), "employee")) for (y, f, t), a in zip(years_on, answers[:n])], code)
    pj = [_or_none(a) for a in answers[n:2 * n]]
    pj_years = None if any(a is None for a in pj) else as_years(list(zip(keys, pj)), code)
    by_month, pj_months, vendors = ([_or_none(a) for a in answers[2 * n:]] + [None] * 3)[:3]
    if period:
        moved = in_dates(memo, first, through)
        by_month = by_month and move_memo_bonuses(by_month, moved, "month")
        vendors = vendors and move_memo_bonuses(vendors, moved, "vendor")
    ledger_name = next((name for a in answers[:n] for r in a.get("rows") or [] if (name := _own_name(r.get("bucket"), a.get("labels") or {}))), "")
    info, entries, held, failed = await asyncio.to_thread(_person_side, code.upper(), ledger_name)
    if pj_years is None or (period and pj_months is None):
        failed.append("payroll journal")
    if period and (by_month is None or vendors is None):
        failed.append("months" if by_month is None else "vendors")
    return {
        "code": code, "name": info.get("name") or ledger_name or code, "email": info.get("email") or "",
        "companyName": info.get("companyName") or "", "department": info.get("department") or "", "title": info.get("title") or "",
        "inPeople": bool(info.get("email") or info.get("name")), "active": info.get("active", True), "leftOn": info.get("leftOn") or "", "nameMismatch": info.get("mismatch") or "",
        "hasRate": bool(entries), "from": first, "to": month_end(months[-1]), "through": through, "today": today,
        "years": by_period(years, pj_years, entries),
        "months": by_period(by_month or {}, pj_months, entries),
        "vendors": by_vendor(vendors or {}),
        "openWith": held, "failed": failed, "payrollJournals": list(PAYROLL_JOURNALS),
    }


_SPEC = re.compile(r"^[A-Za-z0-9._-]{1,24}(:[dcbn])?$")
_EMP = re.compile(r"^[A-Za-z0-9 ._-]{1,40}$")
MAX_DRILL_ACCOUNTS = 60
MAX_DRILL_PEOPLE = 500
DRILL_PAGE = 1000


# What a drill-down line carries: the ledger search's own fields, so the
# screen lays it out in Intacct's General Ledger columns (item 17: Posted
# Date, Doc, Memo, Location, Vendor, Customer, Item, Employee, Department,
# Debit, Credit) with the other reports' lines.
_GL_FIELDS = ("line_id", "entry_id", "entry_no", "entry_date", "doc", "journal", "gl_code", "account_name", "memo", "description",
              "location", "location_name", "department", "department_name", "vendor_id", "vendor_name", "customer_id", "customer_name",
              "employee_id", "employee_name", "project_id", "project_name", "item_id", "item_name")


def drill_line(x: dict, side: str) -> dict:
    """One ledger line for the drill-down, in the ledger search's shape. Only
    the side asked for counts on a split account (the health split), so the
    other side is zero here; `amount` is debits less credits, as on the report."""
    debit, credit = _r2(x.get("debit")), _r2(x.get("credit"))
    if side == "d":
        credit = 0.0
    elif side == "c":
        debit = 0.0
    out = {k: ("" if x.get(k) is None else str(x.get(k))) for k in _GL_FIELDS}
    return {**out, "debit": debit, "credit": credit, "amount": _r2(debit - credit)}


@router.get("/lines")
async def compensation_lines(from_: str = Query(alias="from"), to: str = Query(...), employees: str = Query(...), accounts: str = Query(...),
                             payroll: bool = False, vendor: str = "",
                             scope: dict = Depends(comp_scope), _su: dict = Depends(require_stepup)):
    """The ledger lines behind one figure (10/27 call, item 17): the employees'
    lines on those accounts between two ISO dates. Each account may say
    `:d` / `:c` - only its debits / credits (the health split). Sorted by date;
    `truncated` when an account had more than DRILL_PAGE lines. `payroll` =
    only the payroll journal's lines (the employee's side of pay is read from
    it alone); `vendor` = only the lines paid through that vendor."""
    for v, what in ((from_, "from"), (to, "to")):
        try:
            date.fromisoformat(v)
        except ValueError:
            raise HTTPException(status_code=400, detail=f"{what} must be a date (YYYY-MM-DD)") from None
    codes = list(dict.fromkeys(c.strip() for c in employees.split(",") if c.strip()))
    specs = list(dict.fromkeys(a.strip() for a in accounts.split(",") if a.strip()))
    if not codes or len(codes) > MAX_DRILL_PEOPLE or not all(_EMP.match(c) for c in codes):
        raise HTTPException(status_code=400, detail=f"employees must be 1 to {MAX_DRILL_PEOPLE} employee IDs")
    if not specs or len(specs) > MAX_DRILL_ACCOUNTS or not all(_SPEC.match(a) for a in specs):
        raise HTTPException(status_code=400, detail=f"accounts must be 1 to {MAX_DRILL_ACCOUNTS} account numbers")
    if vendor and not _EMP.match(vendor):
        raise HTTPException(status_code=400, detail="vendor must be a vendor ID")
    location, locs = await _limit(scope, None, None)

    async def one(spec: str):
        acct, _, side = spec.partition(":")
        params = {"from": from_, "to": to, "account": acct, "employee": ",".join(codes), "location": location, "locations": locs,
                  "offset": 0, "limit": DRILL_PAGE}
        if payroll:
            params["journals"] = ",".join(PAYROLL_JOURNALS)
        if vendor:
            params["vendor"] = vendor
        if side == "d":
            params.update(debit_op="gt", debit_v=0)
        elif side == "c":
            params.update(credit_op="gt", credit_v=0)
        elif side == "b":       # the lines whose memo says bonus (move_memo_bonuses)
            params.update(q="bonus", cols=json.dumps({"memo": "bonus"}))
        return side, await accounting._acct_get("/api/internal/search", params)

    lines, truncated = [], False
    for side, data in await asyncio.gather(*[one(s) for s in specs]):
        got = data.get("rows") or []
        truncated = truncated or int(data.get("total") or 0) > len(got)
        if side in ("b", "n"):  # "n": the rest of the account, its bonus lines left out
            got = [x for x in got if bool(_BONUS.search(x.get("memo") or "")) == (side == "b")]
        lines.extend(drill_line(x, side) for x in got)
    lines.sort(key=lambda r: (r["entry_date"], r["entry_no"], r["gl_code"]))
    return {"from": from_, "to": to, "lines": lines, "total": _r2(sum(r["amount"] for r in lines)), "truncated": truncated}


# ── Pay setup, tenure and pay history (Neil, 12/01/2026) ─────────────────────
# The report said what each person COST and nothing about what they are PAID
# or how long they have been here. This read adds it from People: no ledger,
# no Time Clock pass, three table reads for everyone.
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
TYPE_CHANGED, CURRENCY_CHANGED, RULE_CHANGED = "Pay Type Changed", "Currency Changed", "Overtime Rule Changed"


def _day(value) -> str:
    """A stored date as YYYY-MM-DD, or '' when it is not one."""
    v = str(value or "").strip()[:10]
    if not _DAY.match(v):
        return ""
    try:
        date.fromisoformat(v)
    except ValueError:
        return ""
    return v


def annual_base(pay_type: str, rate: float) -> float:
    """The pay setup carried over a year (accounting_assumptions.COMP_ANNUAL_HOURS). Pure."""
    return _r2(float(rate or 0) * (12 if pay_type == "salary" else A.COMP_ANNUAL_HOURS))


def pay_changes(history: list) -> list:
    """Pay & Benefits' history (hr.rate_history_list, newest first) with what
    each entry changed from the one before it: `previous`, `change` and `pct`
    when the two are the same kind of pay in the same currency, else a `note`
    saying what changed instead (an hourly rate is never compared with a
    monthly salary, rupees never with dollars). Oldest first. Pure."""
    out, prev = [], None
    for h in reversed(history or []):
        e = {"effectiveDate": _day(h.get("effectiveDate")), "payType": "salary" if h.get("payBasis") == "salary" else "hourly",
             "rate": round(float(h.get("base") or 0), 4), "currency": h.get("currency") or "USD", "changedBy": h.get("changedBy") or "",
             "changedAt": h.get("changedAt") or "", "previous": None, "change": None, "pct": None, "note": ""}
        if prev is not None:
            if prev["payType"] != e["payType"]:
                e["note"] = TYPE_CHANGED
            elif prev["currency"] != e["currency"]:
                e["note"] = CURRENCY_CHANGED
            elif prev["rate"] == e["rate"]:
                e["note"] = RULE_CHANGED   # a row is only added when something changed; the pay did not
            else:
                e["previous"], e["change"] = prev["rate"], round(e["rate"] - prev["rate"], 4)
                e["pct"] = round(e["change"] / prev["rate"] * 100, 2) if prev["rate"] else None
        out.append(e)
        prev = e
    return out


def _is_pay_change(e: dict) -> bool:
    return e.get("change") is not None or e.get("note") in (TYPE_CHANGED, CURRENCY_CHANGED)


def pay_summary(changes: list, today: str) -> dict:
    """What is in force on `today` (YYYY-MM-DD) from pay_changes' list: the
    latest entry on or before it - the timecard's own rule (timeclock._rate_on:
    '' is "since always", and a person whose only entry is still ahead is
    priced at it) - the last entry that changed the pay, and the next one
    already entered for a later day. Pure."""
    if not changes:
        return {"payType": "", "rate": 0.0, "currency": "", "rateEffective": "", "annualBase": 0.0, "lastChange": None,
                "monthsSinceChange": None, "upcoming": None}
    import hr_analytics
    past = [e for e in changes if e["effectiveDate"] <= today]
    cur = past[-1] if past else changes[0]
    ahead = [e for e in changes if e["effectiveDate"] > today and e is not cur]
    last = next((e for e in reversed(past) if _is_pay_change(e)), None)
    since = hr_analytics._months_since(last["effectiveDate"], date.fromisoformat(today)) if last and last["effectiveDate"] else None
    pick = ("effectiveDate", "previous", "rate", "change", "pct", "note", "payType", "currency")
    return {"payType": cur["payType"], "rate": cur["rate"], "currency": cur["currency"], "rateEffective": cur["effectiveDate"],
            "annualBase": annual_base(cur["payType"], cur["rate"]),
            "lastChange": {k: last[k] for k in pick} if last else None, "monthsSinceChange": since,
            "upcoming": {k: ahead[0][k] for k in pick} if ahead else None}


def tenure_months(start: str, today: str) -> Optional[int]:
    """Whole months from the start date to `today` (HR Analytics' own count), or None with no start date or one still ahead. Pure."""
    if not start or start > today:
        return None
    import hr_analytics
    return hr_analytics._months_since(start, date.fromisoformat(today))


def _pay_sync(db: Session, today: str) -> dict:
    """Everyone in People with their pay setup, as of `today`. Three reads."""
    from routers import hr
    companies = {c.id: c.name or "" for c in db.query(models.HrEntity).all()}
    everyone = db.query(models.NexusEmployee).execution_options(include_deleted=True).all()
    names = {}
    for e in everyone:
        if e.work_email:
            names[e.work_email.lower()] = (e.display_name or f"{e.first_name or ''} {e.last_name or ''}").strip()
    rates = {(r.employee_email or "").lower(): r for r in db.query(models.PayrollRate).all()}
    hist: dict[str, list] = {}
    for r in db.query(models.PayrollRateHistory).all():
        hist.setdefault((r.employee_email or "").lower(), []).append(r)
    people: dict[str, dict] = {}
    no_start, no_rate, first_dated = [], [], ""
    # As _people_and_rates: an active record wins over an old one with the same email.
    for e in sorted(everyone, key=lambda e: ((e.status or "active") in ("active", "onboarding") and not (e.deleted_at or ""))):
        em = (e.work_email or "").lower()
        active = (e.status or "active") in ("active", "onboarding") and not (e.deleted_at or "")
        rows = sorted(hist.get(em, []), key=lambda r: ((r.effective_date or ""), (r.created_at or ""))) if em else []
        changes = pay_changes(hr.rate_history_list(rows, rates.get(em) if em else None))
        own_first = ""   # the first day Nexus has a dated pay entry for THIS person
        for c in changes:
            c["changedBy"] = names.get(c["changedBy"].lower(), c["changedBy"])
            if c["effectiveDate"] and (not own_first or c["effectiveDate"] < own_first):
                own_first = c["effectiveDate"]
        if own_first and (not first_dated or own_first < first_dated):
            first_dated = own_first
        start = _day(e.start_date)
        name = (e.display_name or f"{e.first_name or ''} {e.last_name or ''}").strip()
        people[em or f"id:{e.id}"] = {
            "email": em, "code": (e.employee_code or "").strip(), "name": name, "company": e.company or "",
            "companyName": companies.get(e.company or "", ""), "department": e.department or "",
            "title": e.job_title or e.designation or "", "employmentType": e.employment_type or "", "active": active,
            "internal": (e.identity_type or "internal") == "internal", "startDate": start,
            "tenureMonths": tenure_months(start, today) if active else None, "historyFrom": own_first,
            **pay_summary(changes, today), "history": list(reversed(changes)),
        }
    for p in people.values():
        if p["active"] and p["internal"]:
            if not p["startDate"]:
                no_start.append(p["name"])
            if not p["rate"]:
                no_rate.append(p["name"])
    rows = sorted(people.values(), key=lambda p: (p["companyName"].lower(), p["department"].lower(), p["name"].lower()))
    return {"asOf": today, "annualHours": A.COMP_ANNUAL_HOURS, "historyFrom": first_dated, "people": rows,
            "gaps": {"noStartDate": sorted(no_start), "noRate": sorted(no_rate)}}


@router.get("/pay")
def compensation_pay(_su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    """Hire date, tenure, the pay in force today and every change on record,
    per person in People. A sync route: FastAPI runs it in the threadpool."""
    import hr_analytics
    return _pay_sync(db, hr_analytics.today_in(hr_analytics.DEFAULT_TZ).isoformat())


# ── Pay history from before Nexus: a one-time import (Neil, 12/01/2026) ──────
# Nexus holds a pay change only from the day it was first recorded here, so a
# person hired in 2019 shows one rate "since always". Neil chose (plan of
# 12/01/2026, decision 1) a one-time import the Controller fills from payroll
# records. It writes PayrollRateHistory - the table every Time Sheet is priced
# from - so it is held to ONE rule that keeps payroll exactly as it is:
#
#   every imported day is BEFORE the first day Nexus has anything for the
#   person (their first punch, their first dated pay change, the day their
#   record was made), and where days after that are still priced at the "since
#   always" rate, the LAST imported rate must BE that rate.
#
# So no day Nexus prices today reads a different rate after the import
# (test_accounting_compensation_pay_import walks every punch day to prove it).
# A change from a day Nexus already prices is made in People > Pay & Benefits,
# as always. The "since always" row becomes the earliest imported entry - it
# is the same fact, now dated - and the rest are added. Who may do it: this
# report's own gate AND Pay & Benefits' own write permission (the hr_comp
# grant at Editor, hr.require_hr_comp_write), inside the caller's People
# company scope, never their own pay. Nothing is deleted.
from pydantic import BaseModel  # noqa: E402

require_pay_write = require_module_grant("hr_comp", "editor", bypass_level="owner")   # = hr.require_hr_comp_write
MAX_IMPORT_ROWS = 2000
_PAY_TYPES = {"hourly": "hourly", "hour": "hourly", "salary": "fixed", "salaried": "fixed", "fixed": "fixed", "monthly": "fixed"}


class PayHistoryRow(BaseModel):
    employee: Optional[str] = ""        # the employee ID (E-0084) or the work email
    effectiveDate: Optional[str] = ""   # MM/DD/YYYY (or YYYY-MM-DD)
    payType: Optional[str] = ""         # Hourly | Salary
    rate: Optional[str] = ""            # the hourly rate, or the salary PER MONTH


class PayHistoryIn(BaseModel):
    rows: list[PayHistoryRow]
    dryRun: bool = True


def _import_day(value: str) -> str:
    v = str(value or "").strip()
    for fmt in ("%m/%d/%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(v, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return ""


def _import_rate(value) -> Optional[float]:
    try:
        v = float(str(value or "").replace("$", "").replace(",", "").strip())
    except ValueError:
        return None
    return round(v, 4) if v > 0 else None


def _us(day: str) -> str:
    return f"{day[5:7]}/{day[8:10]}/{day[:4]}" if _DAY.match(day or "") else day


def _pay_words(pay_type: str, rate: float) -> str:
    return f"{float(rate):z,.2f} {'per month' if pay_type == 'fixed' else 'per hour'}"


def plan_pay_history(db: Session, rows: list, user: dict, today: str) -> dict:
    """Check every row and say what an import would do, changing nothing.
    Returns {"rows": [one answer per row, in order], "ops": {email: plan}} -
    `ops` holds only people whose every row passed (a person's history goes in
    whole or not at all)."""
    import own_pay
    from routers import hr, timeclock
    everyone = db.query(models.NexusEmployee).execution_options(include_deleted=True).all()
    by_code, by_email = {}, {}
    for e in sorted(everyone, key=lambda e: ((e.status or "active") in ("active", "onboarding") and not (e.deleted_at or ""))):
        if e.employee_code:
            by_code[e.employee_code.strip().upper()] = e
        if e.work_email:
            by_email[e.work_email.strip().lower()] = e
    scope = hr.hr_scope(user, db)
    out, groups = [], {}
    for n, r in enumerate(rows, start=1):
        key = str(r.employee or "").strip()
        emp = by_code.get(key.upper()) or by_email.get(key.lower())
        day, kind, rate = _import_day(r.effectiveDate), _PAY_TYPES.get(str(r.payType or "").strip().lower()), _import_rate(r.rate)
        ans = {"row": n, "employee": key, "name": "", "effectiveDate": day, "payType": "salary" if kind == "fixed" else (kind or ""), "rate": rate, "ok": False, "reason": ""}
        out.append(ans)
        if not key:
            ans["reason"] = "No employee. Give the employee ID (E-0084) or the work email."
        elif emp is None:
            ans["reason"] = f"Nobody in People has the employee ID or work email {key}."
        elif not day:
            ans["reason"] = "Effective Date must be a date, e.g. 03/15/2023."
        elif kind is None:
            ans["reason"] = "Pay Type must be Hourly or Salary."
        elif rate is None:
            ans["reason"] = "Rate must be a number above zero - the hourly rate, or the salary per month."
        if emp is not None:
            ans["name"] = (emp.display_name or f"{emp.first_name or ''} {emp.last_name or ''}").strip()
            # Pay is kept by work email: a rehire's two People rows are one person here.
            em_key = (emp.work_email or "").strip().lower()
            emp = by_email.get(em_key, emp)
            groups.setdefault(em_key or emp.id, {"emp": emp, "rows": []})["rows"].append((ans, day, kind, rate))
    ops = {}
    for g in groups.values():
        emp, items = g["emp"], g["rows"]
        name = (emp.display_name or f"{emp.first_name or ''} {emp.last_name or ''}").strip()
        em = (emp.work_email or "").strip().lower()

        def refuse(reason, only=None, items=items):
            for ans, *_ in items:
                if not ans["reason"] and (only is None or ans in only):
                    ans["reason"] = reason
        if any(a["reason"] for a, *_ in items):
            refuse(f"Not imported: another row for {name} has to be fixed first.")
            continue
        try:
            hr._assert_scope(emp, scope)
        except HTTPException:
            refuse(f"{name} is outside the companies you may set pay for.")
            continue
        if not em:
            refuse(f"{name} has no work email in People; pay is kept by it.")
            continue
        if own_pay.own_pay_locked(db, user, em, min_level=5, module_id="hr_comp"):
            refuse(own_pay.OWN_PAY)
            continue
        rate_row = db.query(models.PayrollRate).filter(models.PayrollRate.employee_email == em).first()
        hist = timeclock._rate_history(db, em)
        if not hist and not (rate_row and (float(rate_row.hourly_rate or 0) or float(rate_row.monthly_salary or 0))):
            refuse(f"{name} has no pay rate in People yet. Set today's pay on People > Pay & Benefits first.")
            continue
        days = [d for _a, d, _k, _r in items]
        dup = {d for d in days if days.count(d) > 1}
        if dup:
            refuse(f"Two rows for {name} have the same Effective Date.", only=[a for a, d, *_ in items if d in dup])
            refuse(f"Not imported: another row for {name} has to be fixed first.")
            continue
        dated = [h.effective_date for h in hist if h.effective_date]
        first_punch = (db.query(models.TimePunch.local_date).filter(models.TimePunch.employee_email == em, models.TimePunch.local_date != "")
                       .order_by(models.TimePunch.local_date.asc()).first())
        floor = min([d for d in (today, _day(emp.created_at), first_punch[0] if first_punch else "", min(dated) if dated else "") if d])
        # Fixed pay is priced by the calendar day, so the whole month of the first punch is already priced.
        if first_punch and timeclock._rate_on(db, em, floor, hist=hist, rate_row=rate_row)["payType"] == "fixed":
            floor = min(floor, f"{first_punch[0][:7]}-01")
        late = [a for a, d, *_ in items if d >= floor]
        if late:
            refuse(f"Must be before {_us(floor)}, the first day Nexus has on record for {name}. A change from that day on is made in People > Pay & Benefits.", only=late)
            refuse(f"Not imported: another row for {name} has to be fixed first.")
            continue
        now = timeclock._rate_on(db, em, floor, hist=hist, rate_row=rate_row)   # what a day from `floor` is priced at today
        ordered = sorted(items, key=lambda it: it[1])
        _a, _d, last_kind, last_rate = ordered[-1]
        now_rate = now["monthlySalary"] if now["payType"] == "fixed" else now["hourlyRate"]
        if (not dated or floor < min(dated)) and (last_kind != now["payType"] or abs(last_rate - float(now_rate or 0)) > 0.00005):
            refuse(f"The last rate in the file must be the one Nexus has from {_us(floor)}: {_pay_words(now['payType'], now_rate)}. "
                   f"The file ends at {_pay_words(last_kind, last_rate)}. Add the row for that rate, or fix it.")
            continue
        for ans, *_ in items:
            ans["ok"] = True
        ops[em] = {"entries": [(d, k, r) for _a, d, k, r in ordered], "currency": now["currency"], "overtimeRule": now["overtimeRule"],
                   "undated": next((h for h in hist if not h.effective_date), None)}
    return {"rows": out, "ops": ops}


def apply_pay_history(db: Session, ops: dict, by: str) -> int:
    """Write what plan_pay_history allowed. Returns how many entries went in."""
    import uuid
    at, n = datetime.now(timezone.utc).isoformat(), 0
    for em, op in ops.items():
        entries = list(op["entries"])
        if op["undated"] is not None:
            # "Since always" is the earliest entry, now with its day.
            d, k, r = entries.pop(0)
            h = op["undated"]
            h.effective_date, h.pay_type, h.created_by, h.created_at = d, k, by, at
            h.hourly_rate, h.monthly_salary = (0.0, r) if k == "fixed" else (r, 0.0)
            n += 1
        for d, k, r in entries:
            db.add(models.PayrollRateHistory(id=str(uuid.uuid4()), employee_email=em, effective_date=d, pay_type=k,
                                             hourly_rate=0.0 if k == "fixed" else r, monthly_salary=r if k == "fixed" else 0.0,
                                             currency=op["currency"], overtime_rule=op["overtimeRule"], created_by=by, created_at=at))
            n += 1
    db.commit()
    return n


@router.post("/pay-history/import")
def import_pay_history(body: PayHistoryIn, user: dict = Depends(require_pay_write), _su: dict = Depends(require_stepup),
                       db: Session = Depends(get_db)):
    """Check (dryRun, the default) or import pay history from before Nexus. A
    person's rows go in whole or not at all; the answer says why for each row."""
    import hr_analytics
    if not body.rows:
        raise HTTPException(status_code=400, detail="The file has no rows.")
    if len(body.rows) > MAX_IMPORT_ROWS:
        raise HTTPException(status_code=400, detail=f"The file has more than {MAX_IMPORT_ROWS:,} rows. Import it in parts.")
    plan = plan_pay_history(db, body.rows, user, hr_analytics.today_in(hr_analytics.DEFAULT_TZ).isoformat())
    ready = sum(1 for r in plan["rows"] if r["ok"])
    imported = 0 if body.dryRun else apply_pay_history(db, plan["ops"], user["email"])
    return {"dryRun": body.dryRun, "rows": plan["rows"], "people": len(plan["ops"]), "ready": ready,
            "refused": len(plan["rows"]) - ready, "imported": imported}
