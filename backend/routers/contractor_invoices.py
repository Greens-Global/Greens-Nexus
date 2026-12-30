"""Contractor invoices (Pranshu + Neil, Oct 21 2026).

A contractor (NexusEmployee.employment_type == 'contractor') invoices their
own company for a finalized Time Sheet period. The amount IS the finalized
card's pay (timeclock.finalize_timecard's frozen snapshot: fixed fee minus
absences, or hours x rate) - nothing is recalculated here.

Flow: finalize_timecard -> draft_for (a DRAFT row numbered from
contractor.invoice_next_number, a bell to the company's HR contact) -> HR
clicks Approve & Send -> the PDF is emailed to the company's
invoice_recipients with the contractor in cc, stored in hr-docs and filed to
the person's Egnyte folder best-effort on a thread. The email is sent on
HR's click only, never inside finalize (that runs inside the Nexus Sign seal
transaction). unfinalize voids the draft; a sent invoice stays.

The invoice is the contractor's own document: no Greens branding. DejaVu
Sans (backend/assets) carries the rupee sign the core PDF fonts lack.

The invoice accounts for its amount (Neil, 12/08/2026: "Invoices should
mention days off and paid leave etc as applicable and make it very clear in
the accounting of the amount"): every figure is a line - the fee, each
deduction with the days it is for and the rate, Extra Time, each kind of
hours, bonuses, an advance repaid - and under the total "Days in <Month>"
says how the month's working days were spent (worked, paid leave by kind,
made up from extra hours, off without pay, holidays), each with its dates.
All of it is frozen in the invoice's snapshot from the finalized card; the
lines always add up to the amount, or the invoice falls back to one line.
"""
from __future__ import annotations

import contextlib
import contextvars
import io
import json
import os
import re
import threading
import uuid
from datetime import date, datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import func
from sqlalchemy.orm import Session

import person_secrets
from auth import get_current_user
from database import get_db
from models import ContractorInvoice, HrEntity, NexusEmployee, NexusNotification, NexusRole
from task_due import us_date

router = APIRouter(prefix="/contractor-invoices", tags=["contractor-invoices"])

_FONT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets")
_FONTS_READY = False
_UNITS = {"INR": ("Rupees", "Paise"), "USD": ("Dollars", "Cents"), "GBP": ("Pounds", "Pence"),
          "EUR": ("Euros", "Cents"), "AED": ("Dirhams", "Fils")}
_ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
         "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"]
_TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── amount in words (Indian system) ──────────────────────────────────────────

def _below_thousand(n: int) -> str:
    out = []
    if n >= 100:
        out.append(f"{_ONES[n // 100]} Hundred")
        n %= 100
    if n >= 20:
        out.append(_TENS[n // 10] + (f" {_ONES[n % 10]}" if n % 10 else ""))
    elif n:
        out.append(_ONES[n])
    return " ".join(out)


def _words(n: int) -> str:
    """0..99,99,99,999 in the Indian system: crore, lakh, thousand, hundred."""
    if n == 0:
        return "Zero"
    parts = []
    for div, name in ((10_000_000, "Crore"), (100_000, "Lakh"), (1000, "Thousand")):
        q, n = divmod(n, div)
        if q:
            parts.append(f"{_words(q) if div == 10_000_000 else _below_thousand(q)} {name}")
    if n:
        parts.append(_below_thousand(n))
    return " ".join(parts)


def amount_in_words(amount: float, currency: str = "INR") -> str:
    """40000 -> 'Forty Thousand Rupees Only'; 123456.5 -> 'One Lakh Twenty Three
    Thousand Four Hundred Fifty Six Rupees and Fifty Paise Only'."""
    unit, sub = _UNITS.get((currency or "INR").upper(), ((currency or "INR").upper(), "Cents"))
    whole = int(round(float(amount or 0), 2))
    frac = int(round((round(float(amount or 0), 2) - whole) * 100))
    if frac >= 100:
        whole, frac = whole + 1, 0
    text = f"{_words(whole)} {unit}"
    if frac:
        text += f" and {_words(frac)} {sub}"
    return f"{text} Only"


# ── data ─────────────────────────────────────────────────────────────────────

def _employee(db: Session, email: str) -> Optional[NexusEmployee]:
    return db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == (email or "").lower()).first()


def _name(emp: Optional[NexusEmployee], email: str) -> str:
    if emp and (emp.first_name or emp.last_name):
        return f"{emp.first_name or ''} {emp.last_name or ''}".strip()
    return (email or "").split("@")[0].replace(".", " ").title()


def _period_text(start: str, end: str) -> str:
    return f"{us_date(start)} - {us_date(end)}"


def _whole_month(start: str, end: str) -> bool:
    import calendar
    try:
        s, e = date.fromisoformat(start[:10]), date.fromisoformat(end[:10])
    except ValueError:
        return False
    return s.day == 1 and (e.year, e.month) == (s.year, s.month) and e.day == calendar.monthrange(s.year, s.month)[1]


def _email_span(start: str, end: str) -> str:
    """What the invoice email says it covers (Pranshu, Oct 23): a whole
    calendar month (a fee contractor) is "for October 2026"; anything else (a
    bi-weekly hourly period) is "from 10/04/2026 to 10/17/2026"."""
    import calendar
    try:
        s, e = date.fromisoformat(start[:10]), date.fromisoformat(end[:10])
    except ValueError:
        return f"for {_period_text(start, end)}"
    if s.day == 1 and (e.year, e.month) == (s.year, s.month) and e.day == calendar.monthrange(s.year, s.month)[1]:
        return f"for {s.strftime('%B %Y')}"
    return f"from {us_date(start)} to {us_date(end)}"


def invoice_email(inv: ContractorInvoice, who: str, approver_name: str, approver_email: str) -> tuple[str, str]:
    """(subject, html) of the Approve & Send email (Pranshu, Oct 23). The
    subject reads like a filing name: "<invoice date> - <contractor> (<total>)",
    the total with any bonuses; the body says which month or which dates."""
    from html import escape as esc
    total = f"{inv.currency} {inv.amount:z,.2f}"
    subject = f"{us_date(inv.invoice_date)} - {who} ({total})"
    by = f"{approver_name} ({approver_email})" if approver_name and approver_name != approver_email else approver_email
    html = (f"<p>Please find attached invoice {inv.number} from {esc(who)} "
            f"{_email_span(inv.period_start, inv.period_end)}: {total}.</p>"
            f"<p>Approved in Nexus by {esc(by)}.</p>")
    return subject, html


def _snapshot(emp: NexusEmployee, ent: Optional[HrEntity], inv: ContractorInvoice) -> dict:
    """The party blocks and lines as the PDF prints them - frozen with the row."""
    bank = (emp.bank or [{}])[0] if emp.bank else {}
    comp = emp.compensation or {}
    return {
        "number": inv.number, "invoiceDate": inv.invoice_date,
        "period": {"start": inv.period_start, "end": inv.period_end, "text": _period_text(inv.period_start, inv.period_end)},
        "currency": inv.currency, "amount": inv.amount, "hours": inv.hours, "rate": inv.rate,
        "description": inv.description, "amountInWords": amount_in_words(inv.amount, inv.currency),
        "billedBy": {"name": _name(emp, inv.employee_email),
                     # Personal Details' current address, else the profile's address fields.
                     "address": (emp.personal or {}).get("currentAddress", "") or ", ".join(
                         p for p in (emp.street_address, emp.city, " ".join(q for q in (emp.state, emp.postal_code) if q)) if p),
                     "phone": emp.phone or "", "email": emp.work_email or "",
                     "pan": (emp.compliance or {}).get("pan", "") or "", "gstin": comp.get("gstin", "") or ""},
        "billedTo": {"name": (ent.legal_name or ent.name) if ent else "", "address": (ent.physical_address or ent.registered_address) if ent else "",
                     # No company email column; a payer's personal mailbox is not the company's.
                     "email": "", "phone": (ent.main_phone or "") if ent else "", "taxId": (ent.tax_id or "") if ent else ""},
        # The account number is frozen SEALED, as People keeps it (Neil,
        # 12/29/2026, person_secrets.py); render_pdf opens it to print it.
        "bank": {"holder": bank.get("holder", "") or "", "number": person_secrets.seal(bank.get("number") or ""),
                 "ifsc": bank.get("routingOrIfsc", "") or "", "type": bank.get("type", "") or "",
                 "bankName": bank.get("bankName", "") or ""},
    }


def _for_final(db: Session, final_id: str) -> Optional[ContractorInvoice]:
    return (db.query(ContractorInvoice)
            .filter(ContractorInvoice.final_approval_id == final_id, ContractorInvoice.status != "void").first())


# A period paid outside Nexus is closed out, not billed (12/08/2026):
# timesheet_review.close_out_outside_nexus finalizes inside no_draft(), so the
# finalize drafts no invoice, uses no invoice number and bells nobody.
_NO_DRAFT: contextvars.ContextVar = contextvars.ContextVar("contractor_invoice_no_draft", default=False)


@contextlib.contextmanager
def no_draft():
    """No contractor invoice is drafted for a time sheet finalized inside the block."""
    token = _NO_DRAFT.set(True)
    try:
        yield
    finally:
        _NO_DRAFT.reset(token)


def draft_for(db: Session, email: str, final_row) -> Optional[ContractorInvoice]:
    """Called by timeclock.finalize_timecard (inside its transaction, the
    final row not yet flushed): a DRAFT invoice for a contractor, numbered
    under the person's row lock; a no-op for everyone else, when the final
    row already has a live invoice, and inside no_draft(). Bells the
    company's HR contact (Global Admins when there is none)."""
    from routers import timeclock as tc
    if _NO_DRAFT.get():
        return None
    email = (email or "").strip().lower()
    emp = _employee(db, email)
    if emp is None or (emp.employment_type or "") != "contractor" or _for_final(db, final_row.id):
        return None
    snap = json.loads(final_row.note or "{}")
    currency = snap.get("currency") or "USD"
    hourly_card = None
    if snap.get("payType") == "fixed":
        amount, hours, rate = float(snap.get("totalPay") or 0), None, None
    else:
        hourly_card = tc._compute_timecard(db, email, final_row.period_start, final_row.period_end)
        totals = hourly_card.get("totals", {})
        amount = float(totals.get("totalPay") or 0)
        hours, rate = round(int(final_row.worked_min or 0) / 60, 2), float(snap.get("rate") or 0)
    # A salary advance repaid from this period (salary_advance.on_finalize,
    # which runs just before this) comes off what is invoiced - its own line.
    import salary_advance
    repaid = salary_advance.applied_in(db, email, final_row.period_start, final_row.period_end)
    amount = round(amount - repaid, 2)
    tc._lock_person(db, email)
    contractor = dict(emp.contractor or {})
    try:
        number = int(contractor.get("invoice_next_number") or 1)
    except (TypeError, ValueError):
        number = 1
    contractor["invoice_next_number"] = number + 1
    emp.contractor = contractor
    ent = db.query(HrEntity).filter(HrEntity.id == (emp.company or "")).first()
    inv = ContractorInvoice(
        id=str(uuid.uuid4()), employee_email=email, company_id=emp.company or "",
        period_start=final_row.period_start, period_end=final_row.period_end, number=number,
        invoice_date=date.today().isoformat(), currency=currency, amount=round(amount, 2),
        hours=hours, rate=rate, description=(contractor.get("invoice_description") or "Services").strip(),
        status="draft", final_approval_id=final_row.id, created_at=_now(), sent_to=[])
    snap_out = _snapshot(emp, ent, inv)
    # Bonuses on the period (Neil, Oct 22) are in `amount`; each prints as its own line.
    snap_out["bonuses"] = [{"description": b.description or "", "amount": round(float(b.amount or 0), 2)}
                           for b in tc._bonus_rows(db, email, final_row.period_start, final_row.period_end)]
    if repaid:
        snap_out["deductions"] = [{"description": salary_advance.LINE_LABEL, "amount": repaid}]
    # India Contractor policy (Oct 27 2026): the monthly amount, less the
    # days still unpaid after the month-end reconciliation, plus Extra Time
    # as its own line - from the frozen finalize snapshot only.
    # Every other invoice is itemized too (12/08/2026): a fixed fee as the
    # fee, its unpaid days and any weekend work; hours by kind.
    bonus_sum = sum(b["amount"] for b in snap_out["bonuses"])
    if snap.get("payType") == "fixed" and isinstance(snap.get("indiaPolicy"), dict):
        lines = policy_lines(snap, final_row.period_start, inv.description)
        days = policy_days(snap, final_row.period_start)
        if days:
            snap_out["days"] = days
    elif snap.get("payType") == "fixed":
        lines = fee_lines(snap, final_row.period_start, final_row.period_end, inv.description, bonus_sum)
    else:
        lines = hours_lines(hourly_card or {}, inv.description)
    # The lines ARE the amount: services = the total, less its bonuses, before
    # an advance comes off. Lines that do not add up to it are never printed -
    # the invoice keeps its one line instead.
    if lines and abs(sum(float(ln.get("amount") or 0) for ln in lines) - (amount + repaid - bonus_sum)) < 0.005:
        snap_out["lines"] = lines
    inv.snapshot = snap_out
    db.add(inv)
    _bell(db, emp, ent, inv)
    return inv


def _hm(minutes) -> str:
    m = max(0, int(minutes or 0))
    return f"{m // 60}h {m % 60:02d}m"


def _n(halves) -> str:
    """Half days as days: 3 -> '1.5'."""
    return f"{int(halves or 0) / 2:g}"


def _plural(days: float) -> str:
    return "" if days <= 1 else "s"


def _month(period_start: str) -> str:
    try:
        return date.fromisoformat((period_start or "")[:10]).strftime("%B %Y")
    except ValueError:
        return period_start


def _one_rate(values) -> Optional[float]:
    """The rate, when every day was at the same one (2 places); else None."""
    seen = {round(float(v or 0), 2) for v in values}
    return seen.pop() if len(seen) == 1 and 0 not in seen else None


def _day_text(ds: str, halves: int, why: str = "") -> str:
    """'12/09/2026' for a whole day, '12/17/2026 (half day)' for half of one,
    with the reason when there is one."""
    bits = [b for b in ("half day" if int(halves or 0) == 1 else "", why) if b]
    return us_date(ds) + (f" ({', '.join(bits)})" if bits else "")


def _unpaid_reason(d: dict, consts: Optional[dict] = None) -> str:
    """Why a working day (or half of it) was not paid: the leave it was, or
    what the hours came to against the policy's own credits (8 h a full day,
    4 h a half day)."""
    cls = (d.get("leaveClass") or "").lower()
    if cls in ("sick", "vacation"):
        return f"{cls} leave, no paid balance left"
    if cls:
        return f"{cls} day"
    if d.get("timeOff"):
        return f"{str(d['timeOff']).lower()}, approved time off"
    if (d.get("dayKind") or d.get("kind")) == "half_holiday":
        return "the working half of a half-day holiday"
    if not int(d.get("workedMin") or 0):
        return "absent"
    consts = consts or {}
    from_work = int(d.get("creditHalves") or 0) - int(d.get("leaveHalves") or 0)
    need = int(consts.get("fullCreditMin") or 480) if from_work >= 1 else int(consts.get("halfCreditMin") or 240)
    return f"under {need / 60:g} hours worked"


def policy_lines(snap: dict, period_start: str, description: str = "") -> list:
    """An India Contractor month as invoice lines (Neil, Oct 27 2026): the
    monthly fee, "Less N unpaid days" (after the reconciliation recovered
    what it could), and Extra Time. Bonuses keep their own lines. The lines
    add up to the finalized totalPay less its bonuses. Each deduction names
    its days and the rate (12/08/2026): `detail` is words, `rate` / `per`
    the money the PDF prints after them, `note` the rule."""
    ip = snap.get("indiaPolicy") or {}
    rec = ip.get("reconciliation") or {}
    frozen = ip.get("days") or {}
    month = _month(period_start)
    base = round(float(ip.get("salaryForPeriod") or 0), 2)
    lines = [{"description": f"Monthly fee for {month}", "detail": (description or "").strip(), "amount": base}]
    deduction = round(float(snap.get("deduction") or 0), 2)
    if deduction:
        days = int(rec.get("unpaidHalves") or 0) / 2
        n = f"{days:g}"
        unpaid = [(ds, d) for ds, d in sorted(frozen.items()) if int(d.get("unpaidHalves") or 0)]
        # Which days and the rate here; why each was off is in "Days in <Month>" (policy_days).
        line = {"description": f"Less {n} unpaid day{'' if days == 1 or days < 1 else 's'}",
                "detail": (", ".join(_day_text(ds, d.get("unpaidHalves")) for ds, d in unpaid)
                           or "Scheduled workdays not credited after the month-end reconciliation"),
                "amount": -deduction}
        rate = _one_rate(d.get("dailyRate") for _ds, d in unpaid) if unpaid else None
        if rate:
            line.update(rate=rate, per="day")
        lines.append(line)
    extra = round(float(rec.get("extraTimePay") or 0), 2)
    if extra:
        consts = ip.get("constants") or {}
        mult = float(consts.get("extraTimeMultiplier") or 1.35)
        per_day = float(consts.get("hoursPerDay") or 9)
        claimed = [(ds, d) for ds, d in sorted(frozen.items()) if int(d.get("extraMin") or 0)]
        line = {"description": f"Extra Time: {_hm(rec.get('extraTimeMin'))} approved",
                "detail": ", ".join(f"{us_date(ds)} ({_hm(d.get('extraMin'))})" for ds, d in claimed),
                "note": f"{mult:g}x the hourly equivalent of the daily rate (daily rate / {per_day:g})",
                "amount": extra}
        daily = _one_rate(d.get("dailyRate") for _ds, d in claimed) if claimed else None
        if daily:
            line.update(rate=round(daily / per_day * mult, 2), per="hour")
        lines.append(line)
    return lines


_LEAVE_WORDS = {"vacation": "Vacation", "sick": "Sick"}


def policy_days(snap: dict, period_start: str) -> Optional[dict]:
    """How an India Contractor month's working days were spent (12/08/2026),
    from the frozen day-by-day reconciliation only: worked, paid leave by
    kind, short days made up from extra hours, days off without pay, each
    with its dates, then the days paid and the company holidays. Counts are
    in days (halves / 2) and always add up to the working days:
    worked + paid leave + holiday halves + made up + unpaid + not over yet."""
    ip = snap.get("indiaPolicy") or {}
    frozen = ip.get("days") or {}
    rec = ip.get("reconciliation") or {}
    if not frozen:
        return None
    scheduled = worked = pending = 0
    leave: dict = {}                      # bucket -> [halves, [day texts]]
    made_up, unpaid, half_hol, holidays = [0, []], [0, []], [0, []], []
    for ds, d in sorted(frozen.items()):
        kind = d.get("dayKind") or d.get("kind")       # the card's day rows say dayKind
        name = (d.get("holidayName") or "").strip()
        if kind == "holiday":
            holidays.append(us_date(ds) + (f" {name}" if name else ""))
            continue
        if kind not in ("scheduled", "half_holiday"):
            continue
        scheduled += 1
        if d.get("credit") == "pending":
            pending += 1
            continue
        credit, lv = int(d.get("creditHalves") or 0), int(d.get("leaveHalves") or 0)
        rc, up = int(d.get("recoveredHalves") or 0), int(d.get("unpaidHalves") or 0)
        hol = 1 if kind == "half_holiday" and credit else 0      # the holiday's own half
        if hol:
            half_hol[0] += 1
            half_hol[1].append(us_date(ds) + (f" {name}" if name else ""))
        worked += max(0, credit - lv - hol)
        if lv:
            slot = leave.setdefault(d.get("leaveBucket") or "", [0, []])
            slot[0] += lv
            slot[1].append(_day_text(ds, lv))
        if rc:
            made_up[0] += rc
            made_up[1].append(_day_text(ds, rc))
        if up:
            unpaid[0] += up
            unpaid[1].append(_day_text(ds, up, _unpaid_reason(d, ip.get("constants"))))
    if not scheduled:
        return None                       # a month frozen before the day kinds were kept: no table, never a wrong one
    rows = [{"label": "Working days in the month", "detail": "", "value": str(scheduled)},
            {"label": "Days worked", "detail": "", "value": _n(worked)}]
    for bucket in sorted(leave, key=lambda b: (b not in _LEAVE_WORDS, b)):
        halves, texts = leave[bucket]
        rows.append({"label": f"Paid leave - {_LEAVE_WORDS.get(bucket, (bucket or 'Leave').title())}",
                     "detail": ", ".join(texts), "value": _n(halves)})
    if not leave:
        rows.append({"label": "Paid leave", "detail": "", "value": "None"})
    if half_hol[0]:
        rows.append({"label": "Half-day holidays", "detail": ", ".join(half_hol[1]), "value": _n(half_hol[0])})
    if made_up[0]:
        rows.append({"label": "Made up from extra hours worked", "detail": ", ".join(made_up[1]),
                     "value": _n(made_up[0])})
    rows.append({"label": "Days off without pay", "detail": ", ".join(unpaid[1]),
                 "value": _n(unpaid[0]) if unpaid[0] else "None"})
    if pending:
        rows.append({"label": "Days not over when the month was finalized", "detail": "Never deducted",
                     "value": str(pending)})
    paid = float(rec.get("paidDays")) if rec.get("paidDays") is not None else scheduled - unpaid[0] / 2
    rows.append({"label": "Days paid", "detail": "", "value": f"{paid:g} of {scheduled}", "strong": True})
    if holidays:
        rows.append({"label": "Company holidays", "detail": ", ".join(holidays) + " - not working days, nothing deducted",
                     "value": str(len(holidays))})
    return {"title": f"Days in {_month(period_start)}", "rows": rows}


def fee_lines(snap: dict, period_start: str, period_end: str, description: str, bonus_sum: float) -> list:
    """A fixed fee that is not on the India Contractor policy, as lines
    (12/08/2026): the fee, "Less N unpaid days" with the card's own reasons,
    and any weekend work - from the frozen finalize figures. The fee is the
    total worked back: total - bonuses + deduction - weekend pay."""
    total = float(snap.get("totalPay") or 0)
    deduction = round(float(snap.get("deduction") or 0), 2)
    weekend = round(float(snap.get("weekendBonus") or 0), 2)
    base = round(total - bonus_sum + deduction - weekend, 2)
    whole_month = _whole_month(period_start, period_end)
    lines = [{"description": (f"Monthly fee for {_month(period_start)}" if whole_month
                              else f"Fee for {_period_text(period_start, period_end)}"),
              "detail": (description or "").strip(), "amount": base}]
    if deduction:
        days = int(snap.get("missedFullDays") or 0) + int(snap.get("missedHalfDays") or 0) / 2
        why = []
        for r in snap.get("missedReasons") or []:
            if isinstance(r, dict):
                n = int(r.get("full") or 0) + int(r.get("half") or 0) / 2
                if n:
                    why.append(f"{r.get('label') or 'Absent'}: {n:g} day{_plural(n)}")
        lines.append({"description": f"Less {days:g} unpaid day{_plural(days)}", "detail": ", ".join(why),
                      "amount": -deduction})
    if weekend:
        n = int(snap.get("weekendDaysWorked") or 0)
        lines.append({"description": "Weekend work" + (f": {n} day{_plural(n)}" if n else ""), "detail": "",
                      "amount": weekend})
    return lines


_HOUR_KINDS = (("regMin", "regPay", "Regular hours"), ("otMin", "otPay", "Overtime"),
               ("dtMin", "dtPay", "Double time"), ("sickMin", "sickPay", "Paid leave - Sick"),
               ("vacationMin", "vacationPay", "Paid leave - Vacation"),
               ("personalMin", "personalPay", "Paid leave - Personal"))


def hours_lines(card: dict, description: str = "") -> list:
    """An hourly period as lines (12/08/2026): each kind of hours the Time
    Sheet priced - regular, overtime, double time, and paid Sick / Vacation /
    Personal hours with their days - then anything else the card paid
    (holiday pay, premiums) as one line. `rate` only where one rate priced
    the whole line. Adds up to the card's total less its bonuses."""
    t = card.get("totals") or {}
    total = round(float(t.get("totalPay") or 0) - float(t.get("bonusPay") or 0), 2)
    lines, listed = [], 0.0
    for min_key, pay_key, label in _HOUR_KINDS:
        minutes, pay = int(t.get(min_key) or 0), round(float(t.get(pay_key) or 0), 2)
        if not minutes and not pay:
            continue
        line = {"description": f"{label}: {_hm(minutes)}", "detail": "", "amount": pay}
        if min_key == "regMin":
            line["detail"] = (description or "").strip()
        elif min_key in ("sickMin", "vacationMin", "personalMin"):
            line["detail"] = ", ".join(f"{us_date(d['date'])} ({_hm(d.get(min_key))})"
                                       for d in card.get("days") or [] if int(d.get(min_key) or 0))
        rate = round(pay * 60 / minutes, 2) if minutes else 0
        if rate and abs(round(minutes / 60 * rate, 2) - pay) < 0.005:
            line.update(rate=rate, per="hour")
        lines.append(line)
        listed += pay
    other = round(total - listed, 2)
    if other > 0:
        lines.append({"description": "Other pay on the Time Sheet", "detail": "Holiday pay and premiums", "amount": other})
    return lines if len(lines) > 1 or (lines and lines[0].get("rate")) else []


def _bell(db: Session, emp: NexusEmployee, ent: Optional[HrEntity], inv: ContractorInvoice) -> None:
    from notify_rollup import upsert_rollup
    hr = ((ent.hr_contact_email if ent else "") or "").strip().lower()
    recipients = [hr] if hr else [r.email.lower() for r in db.query(NexusRole).filter(NexusRole.role == "owner").all()]
    line = f"Invoice {inv.number}, {_period_text(inv.period_start, inv.period_end)}, {inv.currency} {inv.amount:z,.2f}."
    for who in recipients:
        upsert_rollup(db, recipient=who, key=f"contractor-invoice:{inv.id}",
                      title=f"Contractor Invoice to Approve - {_name(emp, inv.employee_email)}", line=line,
                      action={"view": "hr", "sub": "hr-time-invoices"}, company=inv.company_id, replace=True)


def _settle_bell(db: Session, inv: ContractorInvoice, title: str, line: str) -> None:
    """The approve bell is done with (voided or sent): resolved in place for
    everyone who got it, so the bell does not keep asking."""
    from notify_rollup import resolve_rollup
    for row in db.query(NexusNotification.recipient).filter(NexusNotification.ref_id == f"contractor-invoice:{inv.id}").all():
        resolve_rollup(db, recipient=row.recipient, key=f"contractor-invoice:{inv.id}", title=title, line=line)


def void_for_final(db: Session, final_id: str) -> None:
    """unfinalize: the draft goes; a sent invoice is history and stays. A
    draft nobody sent gives its number back when it is the person's latest,
    so a corrected period goes out under the same number (Oct 23: June's
    invoice 1, voided to fix the fee, came back as invoice 2)."""
    inv = _for_final(db, final_id)
    if inv is not None and inv.status == "draft":
        inv.status = "void"
        from routers import timeclock as tc
        tc._lock_person(db, inv.employee_email)
        emp = _employee(db, inv.employee_email)
        contractor = dict((emp.contractor if emp else None) or {})
        try:
            nxt = int(contractor.get("invoice_next_number") or 0)
        except (TypeError, ValueError):
            nxt = 0
        if emp is not None and nxt == (inv.number or 0) + 1:
            contractor["invoice_next_number"] = inv.number
            emp.contractor = contractor
        _settle_bell(db, inv, f"Contractor Invoice Voided - Invoice {inv.number}",
                     "The period was reopened; a new invoice is drafted when it is finalized again.")


def invoice_for_period(db: Session, email: str, start: str, end: str) -> Optional[dict]:
    """The card payload's `invoice` key: the latest non-void invoice of the period."""
    inv = (db.query(ContractorInvoice)
           .filter(ContractorInvoice.employee_email == (email or "").lower(), ContractorInvoice.status != "void",
                   ContractorInvoice.period_start == start, ContractorInvoice.period_end == end)
           .order_by(ContractorInvoice.created_at.desc()).first())
    if inv is None:
        return None
    return {"id": inv.id, "number": inv.number, "status": inv.status, "amount": inv.amount,
            "currency": inv.currency, "sentAt": inv.sent_at or ""}


def card_keys(db: Session, email: str, start: str, end: str, viewer: Optional[dict] = None) -> dict:
    """`viewer` = the person looking at someone else's card: when they may
    Approve & Send this draft (the same rule as the Invoices tab), the card
    offers it right there (Oct 23 - after the signature the card only had
    Preview, and the send looked missing)."""
    emp = _employee(db, email)
    contractor = bool(emp and (emp.employment_type or "") == "contractor")
    inv = invoice_for_period(db, email, start, end) if contractor else None
    if inv and inv["status"] == "draft" and viewer and (viewer.get("email") or "").lower() != (email or "").lower():
        row = db.get(ContractorInvoice, inv["id"])
        try:
            allowed = _hr_companies(viewer, db)
        except HTTPException:
            allowed = set()
        if row is not None and (allowed is None or row.company_id in allowed):
            ent = db.query(HrEntity).filter(HrEntity.id == row.company_id).first()
            inv.update(canSend=True, recipients=list((ent.invoice_recipients if ent else None) or []),
                       companyName=(ent.name if ent else ""),
                       employeeName=(row.snapshot or {}).get("billedBy", {}).get("name") or row.employee_email)
    return {"contractor": contractor, "invoice": inv}


# ── PDF ──────────────────────────────────────────────────────────────────────

def _fonts() -> tuple:
    """DejaVu Sans (has the rupee sign); the core fonts if the files are missing."""
    global _FONTS_READY
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    if not _FONTS_READY:
        try:
            pdfmetrics.registerFont(TTFont("DejaVu", os.path.join(_FONT_DIR, "DejaVuSans.ttf")))
            pdfmetrics.registerFont(TTFont("DejaVu-Bold", os.path.join(_FONT_DIR, "DejaVuSans-Bold.ttf")))
            _FONTS_READY = True
        except Exception as e:  # noqa: BLE001
            print(f"[contractor-invoices] DejaVu fonts not loaded, using Helvetica: {e}")
            return "Helvetica", "Helvetica-Bold"
    return "DejaVu", "DejaVu-Bold"


def _money(amount: float, currency: str, rupee_ok: bool) -> str:
    sym = {"INR": "₹" if rupee_ok else "Rs. ", "USD": "$", "GBP": "£", "EUR": "€"}.get((currency or "").upper())
    return f"{sym}{float(amount or 0):z,.2f}" if sym else f"{currency} {float(amount or 0):z,.2f}"


def render_pdf(snap: dict) -> bytes:
    """The invoice as a PDF. Plain type, hairlines and whitespace only (the
    11/17/2026 look): no boxes, bars or uppercase labels. Money is written
    here, never in the snapshot - the rupee sign depends on the font."""
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import letter
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.platypus import KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    from xml.sax.saxutils import escape as esc

    reg, bold = _fonts()
    rupee_ok = reg == "DejaVu"
    ink, dim, line = colors.HexColor("#1a1a1f"), colors.HexColor("#6b6b75"), colors.HexColor("#c4c7cd")
    S = ParagraphStyle("s", fontName=reg, fontSize=9.5, leading=13, textColor=ink)
    SB = ParagraphStyle("sb", parent=S, fontName=bold)
    LBL = ParagraphStyle("lbl", parent=S, fontName=bold, fontSize=8.5, leading=11, textColor=dim)
    SUB = ParagraphStyle("sub", parent=S, fontSize=8, leading=11, textColor=dim)
    H1 = ParagraphStyle("h1", parent=S, fontName=bold, fontSize=26, leading=30)
    H2 = ParagraphStyle("h2", parent=S, fontName=bold, fontSize=11, leading=14)
    R = ParagraphStyle("r", parent=S, alignment=2)
    RB = ParagraphStyle("rb", parent=SB, alignment=2)
    W = letter[0] - 2 * 54 - 12      # the frame keeps 6pt of padding each side

    def block(label: str, rows: list, lead: bool = True) -> list:
        """A titled stack of lines; `lead` = the first line is the name, in bold."""
        out = [Paragraph(label, LBL)]
        for i, r in enumerate(r for r in rows if r):
            out.append(Paragraph(esc(str(r)), SB if lead and i == 0 else S))
        return out

    def money(amount) -> str:
        return _money(amount, cur, rupee_ok)

    def signed(amount) -> str:
        return ("-" if float(amount or 0) < 0 else "") + money(abs(float(amount or 0)))

    def cell(title: str, sub: str = "") -> list:
        return [Paragraph(esc(title), S)] + ([Paragraph(esc(sub), SUB)] if sub else [])

    def line_sub(ln: dict) -> str:
        """The small print under a line: its days, the rate, the rule."""
        sub = (ln.get("detail") or "").strip()
        if ln.get("rate"):
            sub = f"{sub} at " if sub else "At "
            sub += f"{money(ln['rate'])} per {ln.get('per') or 'day'}"
        if ln.get("note"):
            sub = f"{sub} - {ln['note']}" if sub else str(ln["note"])
        return sub

    by, to, bank = snap.get("billedBy") or {}, snap.get("billedTo") or {}, snap.get("bank") or {}
    cur = snap.get("currency") or "INR"
    meta = Table([[Paragraph("Invoice Number", LBL), Paragraph(esc(str(snap.get("number", ""))), SB)],
                  [Paragraph("Invoice Date", LBL), Paragraph(us_date(snap.get("invoiceDate", "")), S)],
                  [Paragraph("Period", LBL), Paragraph(esc((snap.get("period") or {}).get("text", "")), S)]],
                 colWidths=[90, 150], hAlign="RIGHT")          # the period on one line
    meta.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("BOTTOMPADDING", (0, 0), (-1, -1), 2)]))
    head = Table([[Paragraph("Invoice", H1), meta]], colWidths=[W - 240, 240])
    head.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 0),
                              ("RIGHTPADDING", (0, 0), (-1, -1), 0)]))

    # Who bills, who pays, and where to pay - one row, so the amount and how it was worked
    # out keep the rest of the page (12/08/2026: the bank details stood at the foot before).
    # The invoice is the one paper that prints the whole account number: it is
    # the contractor's own bill, and says where to pay it (person_secrets.py).
    bank_rows = [f"{k}: {v}" for k, v in (("Name", bank.get("holder")),
                                          ("Account", person_secrets.unseal(bank.get("number"))),
                                          ("IFSC", bank.get("ifsc")), ("Type", (bank.get("type") or "").title()),
                                          ("Bank", bank.get("bankName"))) if v]
    cols = [block("Billed By", [by.get("name"), by.get("address"), by.get("phone"), by.get("email"),
                                f"PAN: {by['pan']}" if by.get("pan") else "",
                                f"GSTIN: {by['gstin']}" if by.get("gstin") else ""]),
            block("Billed To", [to.get("name"), to.get("address"), to.get("email"), to.get("phone"),
                                f"GSTIN: {to['taxId']}" if to.get("taxId") else ""])]
    if bank_rows:                          # no account on file = no empty heading
        cols.append(block("Bank Details", bank_rows, lead=False))
    parties = Table([cols], colWidths=[W / 2, W / 2] if len(cols) == 2 else [W - 150 - 166, 150, 166])
    parties.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (0, -1), 0),
                                 ("LEFTPADDING", (1, 0), (-1, -1), 10), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                                 ("LINEABOVE", (0, 0), (-1, 0), 0.8, ink), ("TOPPADDING", (0, 0), (-1, -1), 8)]))

    total = money(snap.get("amount", 0))
    bonuses = snap.get("bonuses") or []
    deductions = snap.get("deductions") or []      # a salary advance repaid from the period
    services = (float(snap.get("amount") or 0) - sum(float(b.get("amount") or 0) for b in bonuses)
                + sum(float(x.get("amount") or 0) for x in deductions))
    if snap.get("lines"):
        # Itemized (India Contractor policy, Oct 27 2026; every invoice, 12/08/2026): each
        # figure with the days it is for and the rate, in the small print under it.
        lines = [[cell(ln.get("description") or "", line_sub(ln)), Paragraph(esc(signed(ln.get("amount"))), R)]
                 for ln in snap["lines"]]
    else:
        sub = ""
        if snap.get("hours") is not None and snap.get("rate") is not None:
            sub = f"{float(snap['hours']):z,.2f} hours x {money(snap['rate'])} per hour"
        lines = [[cell(snap.get("description") or "Services", sub), Paragraph(esc(money(services)), R)]]
    lines += [[Paragraph(f"Bonus: {esc(b.get('description') or '')}", S),
               Paragraph(esc(money(b.get("amount", 0))), R)] for b in bonuses]
    lines += [[Paragraph(f"Less: {esc(x.get('description') or '')}", S),
               Paragraph("-" + esc(money(x.get("amount", 0))), R)] for x in deductions]
    n = len(lines)
    items = Table([[Paragraph("Description", LBL), Paragraph("Amount", ParagraphStyle("lr", parent=LBL, alignment=2))],
                   *lines,
                   [Paragraph("Total", RB), Paragraph(esc(total), RB)]],
                  colWidths=[W - 140, 140])
    items.setStyle(TableStyle([("LINEBELOW", (0, 0), (-1, 0), 0.8, ink), ("LINEBELOW", (0, 1), (-1, n), 0.5, line),
                               ("LINEBELOW", (0, n + 1), (-1, n + 1), 0.8, ink), ("TOPPADDING", (0, 0), (-1, -1), 7),
                               ("BOTTOMPADDING", (0, 0), (-1, -1), 7), ("LEFTPADDING", (0, 0), (-1, -1), 0),
                               ("RIGHTPADDING", (0, 0), (-1, -1), 0), ("VALIGN", (0, 0), (-1, -1), "TOP")]))

    # How the month's working days were spent (policy_days) - words and day counts, no money:
    # what, which days, how many.
    days = snap.get("days") or {}
    day_rows = [r for r in days.get("rows") or [] if isinstance(r, dict)]
    days_tbl = None
    if day_rows:
        days_tbl = Table([[Paragraph(esc(r.get("label") or ""), SB if r.get("strong") else S),
                           Paragraph(esc(r.get("detail") or ""), SUB),
                           Paragraph(esc(str(r.get("value") or "")), RB if r.get("strong") else R)] for r in day_rows],
                         colWidths=[178, W - 178 - 64, 64])
        m = len(day_rows)
        days_tbl.setStyle(TableStyle([("LINEABOVE", (0, 0), (-1, 0), 0.8, ink), ("LINEBELOW", (0, 0), (-1, m - 1), 0.5, line),
                                      ("TOPPADDING", (0, 0), (-1, -1), 4.5), ("BOTTOMPADDING", (0, 0), (-1, -1), 4.5),
                                      ("TOPPADDING", (1, 0), (1, -1), 6),      # the small print sits on the label's baseline
                                      ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                                      ("RIGHTPADDING", (0, 0), (0, -1), 8), ("VALIGN", (0, 0), (-1, -1), "TOP")]))

    words = esc(snap.get("amountInWords") or amount_in_words(snap.get("amount", 0), cur))
    story = [head, Spacer(1, 18), parties, Spacer(1, 22), items, Spacer(1, 10),
             Paragraph(f'<font name="{bold}">Amount in Words:</font> {words}', S), Spacer(1, 24)]
    if days_tbl is not None:
        story.append(KeepTogether([Paragraph(esc(days.get("title") or "Days in the Period"), H2), Spacer(1, 6), days_tbl]))

    def foot(canvas, _doc):
        """At the foot of every page, so a long month never pushes it onto a page of its own."""
        canvas.saveState()
        canvas.setFont(reg, 8)
        canvas.setFillColor(dim)
        canvas.drawCentredString(letter[0] / 2, 34, "This is a computer generated invoice and does not require a signature.")
        canvas.restoreState()

    buf = io.BytesIO()
    SimpleDocTemplate(buf, pagesize=letter, leftMargin=54, rightMargin=54, topMargin=54, bottomMargin=54,
                      title=f"Invoice {snap.get('number', '')}", author=by.get("name") or "").build(
        story, onFirstPage=foot, onLaterPages=foot)
    return buf.getvalue()


def _filename(inv: ContractorInvoice) -> str:
    who = re.sub(r'[\\/:*?"<>|]+', " ", (inv.snapshot or {}).get("billedBy", {}).get("name") or inv.employee_email).strip()
    return f"{inv.invoice_date} - Invoice {inv.number} - {who}.pdf"


# ── access ───────────────────────────────────────────────────────────────────

def _hr_companies(user: dict, db: Session) -> Optional[set]:
    """None = every company; else the companies this HR person may act for:
    an administrator or Full HR grant (within hr_scope) plus any company they
    are the HR contact of. 403 when that is nothing."""
    from auth import _LEVELS, _MODULE_LEVEL_RANK, TeamScope, _module_level, hr_scope
    me = (user.get("email") or "").lower()
    full = user.get("level", 0) >= _LEVELS["administrator"] or _module_level(me, "hr", db) >= _MODULE_LEVEL_RANK["full"]
    scope = hr_scope(user, db) if full else set()
    if full and scope is None:
        return None
    contact = {e.id for e in db.query(HrEntity).filter(func.lower(HrEntity.hr_contact_email) == me).all()}
    out = (set() if isinstance(scope, TeamScope) else set(scope or ())) | contact
    if not out:
        raise HTTPException(403, "HR only")
    return out


def _get(db: Session, inv_id: str) -> ContractorInvoice:
    inv = db.query(ContractorInvoice).filter(ContractorInvoice.id == inv_id).first()
    if inv is None:
        raise HTTPException(404, "Invoice not found")
    return inv


def _out(db: Session, inv: ContractorInvoice, ents: dict, with_recipients: bool) -> dict:
    ent = ents.get(inv.company_id)
    if ent is None and inv.company_id:
        ent = ents[inv.company_id] = db.query(HrEntity).filter(HrEntity.id == inv.company_id).first()
    d = {"id": inv.id, "employeeEmail": inv.employee_email,
         "employeeName": (inv.snapshot or {}).get("billedBy", {}).get("name") or inv.employee_email,
         "companyId": inv.company_id, "companyName": (ent.name if ent else "") or "",
         "periodStart": inv.period_start, "periodEnd": inv.period_end, "number": inv.number,
         "invoiceDate": inv.invoice_date, "currency": inv.currency, "amount": inv.amount, "hours": inv.hours,
         "rate": inv.rate, "description": inv.description, "status": inv.status, "createdAt": inv.created_at,
         "approvedBy": inv.approved_by or "", "sentAt": inv.sent_at or "", "sentTo": list(inv.sent_to or [])}
    if with_recipients:
        d["recipients"] = list((ent.invoice_recipients if ent else None) or [])
    return d


# ── endpoints ────────────────────────────────────────────────────────────────

@router.get("")
def list_invoices(status: str = "draft", company: str = "", user: dict = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    allowed = _hr_companies(user, db)
    q = db.query(ContractorInvoice)
    if status != "all":
        q = q.filter(ContractorInvoice.status == (status if status in ("draft", "sent", "void") else "draft"))
    if company:
        if allowed is not None and company not in allowed:
            raise HTTPException(404, "Company not found")
        q = q.filter(ContractorInvoice.company_id == company)
    elif allowed is not None:
        q = q.filter(ContractorInvoice.company_id.in_(sorted(allowed)))
    ents: dict = {}
    rows = q.order_by(ContractorInvoice.created_at.desc()).all()
    return {"invoices": [_out(db, r, ents, True) for r in rows]}


@router.get("/mine")
def my_invoices(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (db.query(ContractorInvoice)
            .filter(ContractorInvoice.employee_email == (user.get("email") or "").lower(),
                    ContractorInvoice.status != "void")
            .order_by(ContractorInvoice.created_at.desc()).all())
    ents: dict = {}
    return {"invoices": [_out(db, r, ents, False) for r in rows]}


def _may_read(user: dict, db: Session, inv: ContractorInvoice) -> None:
    if inv.employee_email == (user.get("email") or "").lower():
        return
    allowed = _hr_companies(user, db)
    if allowed is not None and inv.company_id not in allowed:
        raise HTTPException(404, "Invoice not found")


@router.get("/{inv_id}/pdf")
def invoice_pdf(inv_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    inv = _get(db, inv_id)
    _may_read(user, db, inv)
    blob = b""
    if inv.status == "sent" and inv.pdf_path:
        from routers.esign import _DOC_BUCKET, _storage_fetch
        got = _storage_fetch(_DOC_BUCKET, inv.pdf_path)
        blob = got.content if got.is_success else b""
    blob = blob or render_pdf(inv.snapshot or {})
    return Response(blob, media_type="application/pdf",
                    headers={"Content-Disposition": f'inline; filename="{_filename(inv)}"'})


def _file_to_egnyte(inv_id: str, blob: bytes, name: str) -> None:
    """Best-effort, on its own thread and session: the person's Egnyte folder."""
    from database import SessionLocal
    try:
        import egnyte_wiring
        from services import egnyte as svc
        db = SessionLocal()
        try:
            inv = db.query(ContractorInvoice).filter(ContractorInvoice.id == inv_id).first()
            emp = _employee(db, inv.employee_email) if inv else None
            folder = egnyte_wiring.provision_person_folder(emp, db) if emp else ""
            if not folder:
                return
            path = f"{egnyte_wiring.person_subfolder(folder, 'Paystubs & Compensation')}/{name}"
            svc.upload_file(path, blob)
            inv.egnyte_path = path
            db.commit()
        finally:
            db.close()
    except Exception as e:  # noqa: BLE001 - filing never fails a sent invoice
        print(f"[contractor-invoices] Egnyte filing failed for {inv_id}: {type(e).__name__}: {e}")


@router.post("/{inv_id}/send")
def send_invoice(inv_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import graph_mail
    allowed = _hr_companies(user, db)
    inv = _get(db, inv_id)
    if allowed is not None and inv.company_id not in allowed:
        raise HTTPException(404, "Invoice not found")
    if inv.status != "draft":
        raise HTTPException(409, f"This invoice is already {inv.status}")
    ent = db.query(HrEntity).filter(HrEntity.id == inv.company_id).first()
    recipients = list((ent.invoice_recipients if ent else None) or [])
    if not recipients:
        raise HTTPException(400, "Set Contractor Invoice Recipients on the company first.")
    snap = inv.snapshot or {}
    blob = render_pdf(snap)
    name = _filename(inv)
    who = (snap.get("billedBy") or {}).get("name") or inv.employee_email
    emailed = False
    if graph_mail.graph_configured():
        me = (user.get("email") or "").lower()
        subject, html = invoice_email(inv, who, _name(_employee(db, me), me), me)
        try:
            graph_mail.send_mail(from_email=graph_mail.DEFAULT_FROM_EMAIL, to=recipients, cc=[inv.employee_email],
                                 subject=subject, html=html,
                                 attachments=[(name, "application/pdf", blob)])
            emailed = True
        except graph_mail.GraphMailError as e:
            raise HTTPException(502, f"The invoice could not be emailed: {e}") from e
    from routers.esign import _DOC_BUCKET, _storage_put
    path = f"contractor-invoices/{inv.id}/{name}"
    put = _storage_put(_DOC_BUCKET, path, blob, "application/pdf", upsert=True)
    if put.is_success:
        inv.pdf_path = path
    else:
        print(f"[contractor-invoices] PDF not stored for {inv.id}: {put.text[:200]}")
    inv.status, inv.sent_at, inv.sent_to, inv.approved_by = "sent", _now(), recipients, (user.get("email") or "").lower()
    _settle_bell(db, inv, f"Contractor Invoice Sent - Invoice {inv.number}", f"Sent to {', '.join(recipients)}.")
    db.commit()
    try:
        from services import egnyte as svc
        if svc.configured():
            threading.Thread(target=_file_to_egnyte, args=(inv.id, blob, name), daemon=True).start()
    except Exception as e:  # noqa: BLE001
        print(f"[contractor-invoices] Egnyte not started for {inv.id}: {e}")
    return {"sent": True, "emailed": emailed, "invoice": _out(db, inv, {inv.company_id: ent}, True)}
