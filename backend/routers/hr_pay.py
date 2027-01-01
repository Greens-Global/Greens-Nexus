"""Pay and benefits, the Show of an ID or bank number, workers' comp.

Split out of routers/hr.py on 12/30/2026, moved as it was. It adds its routes to
that file's router, and hr.py loads it and keeps every name: import from
`routers.hr`, never from here. A name read as `hr.x` lives there, or is one a
test replaces there.
"""
import people_guard
import person_secrets
import re
import uuid
from auth import hr_team_limited, is_team_scope
from currency import is_currency
from database import get_db
from datetime import datetime, timezone
from fastapi import Depends, HTTPException
from fastapi.responses import JSONResponse
from models import HrEntity, NexusEmployee, PayrollRate, PayrollRateHistory
from pydantic import BaseModel
from routers.stepup import require_stepup
from sqlalchemy.orm import Session
from typing import Optional
from routers import hr
from routers.hr import router

# ---------------------------------------------------------------------------
# HR Section B - Compensation + Bank (salary-restricted: hr_comp grant / owner)
# ---------------------------------------------------------------------------
class CompensationIn(BaseModel):
    compensation: Optional[dict] = None   # {base, payBasis, frequency, currency, effectiveDate, history[]}
    bank:         Optional[list] = None   # [{holder, number, routingOrIfsc, type, bankName}]
    gstin:        Optional[str] = None    # contractor's GSTIN, kept in compensation JSON beside the bank list (Oct 21)
    pan:          Optional[str] = None    # PAN (India): the SAME compliance.pan, edited here beside the GSTIN too (Oct 23)


@router.get("/employees/{eid}/compensation")
def get_compensation(eid: str, user: dict = Depends(hr.require_comp_read_or_manager),
                     _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(row, hr.hr_scope(user, db))
    if hr_team_limited(user):
        # A manager's read-only view of a direct report (Oct 7): pay, history
        # and benefits - never the bank accounts.
        hr._direct_report_or_404(user, row, db)
        # The GSTIN is bank-grade (Oct 21): a manager never sees it.
        return {"compensation": {k: v for k, v in (row.compensation or {}).items() if k != "gstin"},
                "bank": [], "gstin": "", "pan": "", "readOnly": True,
                "payroll": payroll_fields(db, row), "rateHistory": rate_history_out(db, row)}
    from own_pay import own_pay_locked
    return {"compensation": row.compensation or {}, "bank": person_secrets.bank_out(row.bank),
            "gstin": (row.compensation or {}).get("gstin", ""), "pan": (row.compliance or {}).get("pan", ""),
            "payroll": payroll_fields(db, row), "rateHistory": rate_history_out(db, row),
            # Your own record: pay is read-only (another admin or HR sets it), bank stays yours.
            "ownPayLocked": own_pay_locked(db, user, row.work_email, min_level=5, module_id="hr_comp")}


# ── Pay-record link: the inline "Payroll wage" (PayrollRate, drives the timecard)
#    and the "Pay & Benefits" compensation record mirror each other's pay amount /
#    basis / currency, so the two never disagree. Benefits + bank stay only on comp;
#    weekend OT stays only on the rate. Each syncs the OTHER table directly (no loop).
# Pay-frequency salary paid per month: monthly = base x this.
_SALARY_PER_MONTH = {"monthly": 1.0, "semimonthly": 2.0, "biweekly": 26 / 12, "weekly": 52 / 12}


def sync_comp_from_rate(db: Session, email: str) -> None:
    """Inline Payroll wage saved → reflect it in the Pay & Benefits record."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == (email or "").lower()).first()
    rate = db.query(PayrollRate).filter(PayrollRate.employee_email == (email or "").lower()).first()
    if not emp or not rate:
        return
    comp = dict(emp.compensation or {})
    if (getattr(rate, "pay_type", "hourly") or "hourly") == "fixed":
        # Keep a salary's own pay frequency (a bi-weekly salary decides its Time
        # Sheet's period, 11/06/2026); the base is per that frequency.
        freq = comp.get("frequency") if comp.get("payBasis") == "salary" and comp.get("frequency") in _SALARY_PER_MONTH else "monthly"
        comp["payBasis"], comp["frequency"] = "salary", freq
        comp["base"] = round((getattr(rate, "monthly_salary", 0) or 0) / _SALARY_PER_MONTH[freq], 2)
    else:
        comp["payBasis"] = "hourly"
        comp["base"] = getattr(rate, "hourly_rate", 0) or 0
    comp["currency"] = getattr(rate, "currency", "USD") or "USD"
    emp.compensation = comp


_OT_RULES = ("ca", "federal", "none")


def default_overtime_rule(db: Session, emp: NexusEmployee) -> str:
    """The overtime law that follows from the company's country, not typed per
    person (Charmi, Sep 30): US -> California, IN -> none (India's weekend
    policy is calculated separately), anywhere else -> federal."""
    ent = (db.query(HrEntity).filter(HrEntity.id == emp.company).first()
           if emp is not None and (emp.company or "").strip() else None)
    country = ((ent.country if ent else "") or "US").strip().upper()
    # Oct 20 2026 (Charmi): a US person is on the California rule only when
    # they work in California - work_state.py (CA_SCOPE_BY_WORK_STATE).
    import work_state
    state = work_state.resolve(db, emp)["state"] if (country in ("US", "USA") and emp is not None
                                                     and work_state.CA_SCOPE_BY_WORK_STATE) else ""
    return work_state.default_rule(country, state)


def _work_state_out(db: Session, emp: NexusEmployee) -> dict:
    import work_state
    ws = work_state.resolve(db, emp) if emp is not None else {"state": "", "label": "", "source": ""}
    return {**ws, "stateName": work_state.STATE_NAME.get(ws["state"], ""),
            "byWorkState": work_state.CA_SCOPE_BY_WORK_STATE}


def payroll_fields(db: Session, emp: NexusEmployee) -> dict:
    """The timecard-only part of the pay record, as the Pay & Benefits screen
    shows it: the OT rule in force, full-day hours and the exemption flag.
    The time-tracking exemption is read from the person's role (Settings >
    Access, Visesh Oct 2) - shown read-only here with the role that sets it."""
    from routers.timeclock import is_time_tracking_exempt, time_tracking_exempt_via
    _via = time_tracking_exempt_via(db, emp.work_email) if emp is not None and emp.work_email else ""
    _exempt = is_time_tracking_exempt(db, emp.work_email) if emp is not None and emp.work_email else False
    row = (db.query(PayrollRate).filter(PayrollRate.employee_email == (emp.work_email or "").lower()).first()
           if emp is not None and emp.work_email else None)
    return {
        "payType": (getattr(row, "pay_type", None) or "hourly") if row else "hourly",
        "overtimeRule": (getattr(row, "overtime_rule", None) or default_overtime_rule(db, emp)) if row
                        else default_overtime_rule(db, emp),
        "defaultOvertimeRule": default_overtime_rule(db, emp),
        # Where they work and how we know (Oct 20 2026) - shown beside the rule.
        "workState": _work_state_out(db, emp),
        "fullDayHours": float(getattr(row, "full_day_hours", 8) or 8) if row else 8.0,
        "timeTrackingExempt": _exempt,
        "timeTrackingExemptVia": _via,
        "hourlyRate": float(getattr(row, "hourly_rate", 0) or 0) if row else 0.0,
        "monthlySalary": float(getattr(row, "monthly_salary", 0) or 0) if row else 0.0,
        "isSet": row is not None,
        # Their own country, else their company's: the screen offers the India-only
        # GSTIN and PAN only to people in India (Neil, 11/12/2026).
        "country": _person_country(db, emp),
    }


def _country_of(emp: NexusEmployee, countries: dict) -> str:
    from holiday_policies import person_country
    return person_country(emp, countries.get(getattr(emp, "company", "") or "", ""))


def _person_country(db: Session, emp: NexusEmployee) -> str:
    from holiday_policies import company_countries, person_country
    company = (getattr(emp, "company", "") or "") if emp is not None else ""
    return person_country(emp, company_countries(db, [company]).get(company, ""))


def sync_rate_from_comp(db: Session, emp: NexusEmployee) -> None:
    """Pay & Benefits saved → reflect base/basis/currency in the timecard rate,
    plus the timecard-only fields that live on the comp record since Sep 30
    (overtimeRule, fullDayHours). Pay & Benefits is the
    ONLY writer of PayrollRate from the UI."""
    if not emp or not emp.work_email:
        return
    comp = emp.compensation or {}
    basis = comp.get("payBasis", "")
    base = float(comp.get("base") or 0)
    row = db.query(PayrollRate).filter(PayrollRate.employee_email == emp.work_email.lower()).first()
    if not row:
        row = PayrollRate(employee_email=emp.work_email.lower(),
                          overtime_rule=default_overtime_rule(db, emp))
        db.add(row)
    cur = comp.get("currency") or ""
    if is_currency(cur):
        row.currency = cur
    if basis == "hourly":
        row.pay_type, row.hourly_rate, row.monthly_salary = "hourly", base, 0.0
    elif basis == "salary":
        # base is per the pay frequency - normalize to a MONTHLY figure for the timecard.
        mult = _SALARY_PER_MONTH.get(comp.get("frequency", "monthly"), 1.0)
        row.pay_type, row.monthly_salary, row.hourly_rate = "fixed", round(base * mult, 2), 0.0
    else:
        # daily / fixed_fee have NO timecard pay model - zero the timecard pay so it
        # can't keep silently paying the previous (hourly/salary) model.
        row.pay_type, row.hourly_rate, row.monthly_salary = "hourly", 0.0, 0.0
    # Overtime rule: an explicit choice wins; '' / "company default" follows the
    # company's country (never a per-person guess on the timecard).
    rule = (comp.get("overtimeRule") or "").strip().lower()
    row.overtime_rule = rule if rule in _OT_RULES else default_overtime_rule(db, emp)
    if comp.get("fullDayHours") not in (None, ""):
        try:
            row.full_day_hours = max(1.0, float(comp.get("fullDayHours") or 8))
        except (TypeError, ValueError):
            pass
    # timeTrackingExempt is no longer written here: the exemption is set on the
    # role in Settings > Access (Visesh, Oct 2); a stale value sent is ignored.


def _rate_history_rows(db: Session, email: str) -> list:
    return sorted(db.query(PayrollRateHistory).filter(PayrollRateHistory.employee_email == (email or "").lower()).all(),
                  key=lambda r: ((r.effective_date or ""), (r.created_at or "")))


def ensure_rate_history(db: Session, email: str, by: str = "") -> None:
    """Lazy backfill: a person with a PayrollRate but no history yet gets one
    row from the current rate with effective_date '' ("since always"), so the
    days before their first dated change keep the rate they were paid at.
    Call BEFORE overwriting PayrollRate with a new value."""
    em = (email or "").lower()
    if not em or _rate_history_rows(db, em):
        return
    rate = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
    if not rate:
        return
    db.add(PayrollRateHistory(id=str(uuid.uuid4()), employee_email=em, effective_date="",
                              pay_type=rate.pay_type or "hourly", hourly_rate=float(rate.hourly_rate or 0),
                              monthly_salary=float(rate.monthly_salary or 0), currency=rate.currency or "USD",
                              overtime_rule=rate.overtime_rule or "ca", created_by=by,
                              created_at=datetime.now(timezone.utc).isoformat()))
    db.flush()


def adopt_pending_role(db: Session, emp: NexusEmployee, by: str, ev=None) -> None:
    """A new hire's job role (picked in their hiring packet) is held until
    they have a work email - role membership is keyed by it. Applied here
    when the email lands, only if they have no role yet (never overrides a
    role someone set by hand)."""
    if not emp or not emp.work_email:
        return
    from models import HrLifeEvent, NexusGroup, NexusGroupMember
    email = emp.work_email.lower()
    has_role = (db.query(NexusGroupMember).join(NexusGroup, NexusGroup.id == NexusGroupMember.group_id)
                .filter(NexusGroupMember.email == email, NexusGroup.is_job_role == 1).first())
    if has_role:
        return
    # Offboard took their role away: a rehire's role is picked by hand, never
    # handed back by a profile save (12/22/2026). A new packet (`ev`) still is.
    if ev is None and any(isinstance(x, dict) and x.get("access") for x in (emp.status_log or [])):
        return
    if ev is None:
        # The signed offer letter (Oct 14) or the hiring packet - whichever
        # signed last carries the role they were hired into.
        ev = (db.query(HrLifeEvent).filter(HrLifeEvent.employee_id == emp.id, HrLifeEvent.kind.in_(("offer", "hire")),
                                           HrLifeEvent.status == "completed")
              .order_by(HrLifeEvent.completed_at.desc()).first())
    role_id = ((ev.inputs or {}).get("role_id") if ev else "") or ""
    jr = db.query(NexusGroup).filter(NexusGroup.id == role_id, NexusGroup.is_job_role == 1).first() if role_id else None
    if jr:
        from routers.jobroles import apply_job_role
        apply_job_role(db, jr, email, by)


def move_pay_to_email(db: Session, old: str, new: str) -> None:
    """A work email changed after pay was saved: the timecard rate and its
    history are keyed by email, so they follow the person to the new address
    (12/04/2026: a rate left under the old email showed $0 on the Time Sheet
    for weeks while Pay & Benefits showed the pay). A rate already under the
    new address is never overwritten."""
    old, new = (old or "").strip().lower(), (new or "").strip().lower()
    if not old or not new or old == new:
        return
    if db.query(PayrollRate).filter(PayrollRate.employee_email == new).first() is None:
        db.query(PayrollRate).filter(PayrollRate.employee_email == old).update(
            {"employee_email": new}, synchronize_session=False)
    if not _rate_history_rows(db, new):
        db.query(PayrollRateHistory).filter(PayrollRateHistory.employee_email == old).update(
            {"employee_email": new}, synchronize_session=False)


def adopt_pending_pay(db: Session, emp: NexusEmployee, by: str) -> None:
    """A hire's offer pay waits on the employee record (compensation) because
    the timecard rate is keyed by WORK email, which a new hire does not have
    until their Microsoft 365 account exists. Called the moment a work email
    first lands on the record: if the record carries pay and there is no
    timecard rate yet, create it, dated from the compensation's effective date
    (the start date for a hire). A person who already has a rate is left alone
    - Pay & Benefits stays the only thing that changes an existing rate."""
    if not emp or not emp.work_email:
        return
    adopt_pending_role(db, emp, by)
    comp = emp.compensation or {}
    if not str(comp.get("base") or "").strip() or not comp.get("payBasis"):
        return
    if db.query(PayrollRate).filter(PayrollRate.employee_email == emp.work_email.lower()).first():
        return
    sync_rate_from_comp(db, emp)
    db.flush()
    append_rate_history(db, emp, str(comp.get("effectiveDate") or ""), by=by)


def append_rate_history(db: Session, emp: NexusEmployee, effective_date: str, by: str) -> None:
    """One row per compensation save that changes the pay or its effective
    date. Saving the same effective date twice corrects that row in place (a
    typo fixed a minute later is not a second raise). Called AFTER
    sync_rate_from_comp, so PayrollRate already holds the new values."""
    if not emp or not emp.work_email:
        return
    em = emp.work_email.lower()
    rate = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
    if not rate:
        return
    eff = (effective_date or "").strip()[:10]
    vals = {"pay_type": rate.pay_type or "hourly", "hourly_rate": float(rate.hourly_rate or 0),
            "monthly_salary": float(rate.monthly_salary or 0), "currency": rate.currency or "USD",
            "overtime_rule": rate.overtime_rule or "ca"}
    rows = _rate_history_rows(db, em)
    same = next((r for r in rows if (r.effective_date or "") == eff), None)
    if same is not None:
        if any(getattr(same, k) != v for k, v in vals.items()):
            # The correction is the latest change: Changed By names who made it (11/04/2026).
            for k, v in vals.items():
                setattr(same, k, v)
            same.created_by, same.created_at = by, datetime.now(timezone.utc).isoformat()
        return
    if rows:
        last = rows[-1]
        unchanged = all(getattr(last, k) == v for k, v in vals.items())
        if unchanged:
            return   # nothing about the pay changed - no new period
    db.add(PayrollRateHistory(id=str(uuid.uuid4()), employee_email=em, effective_date=eff,
                              created_by=by, created_at=datetime.now(timezone.utc).isoformat(), **vals))


def rate_history_list(rows: list, rate=None) -> list:
    """rate_history_out's rule without its reads, so a report over everyone
    (Accounting > Compensation, 12/01/2026) prices no query per person:
    `rows` = one person's PayrollRateHistory oldest first, `rate` = their
    PayrollRate (read only when there are no rows). Newest first. Pure."""
    out = [{"id": r.id, "effectiveDate": r.effective_date or "", "payType": r.pay_type or "hourly",
            "base": float(r.monthly_salary or 0) if (r.pay_type or "hourly") == "fixed" else float(r.hourly_rate or 0),
            "payBasis": "salary" if (r.pay_type or "hourly") == "fixed" else "hourly",
            "currency": r.currency or "USD", "overtimeRule": r.overtime_rule or "ca",
            "changedBy": r.created_by or "", "changedAt": r.created_at or ""} for r in rows or []]
    if not out:
        if rate and (float(rate.hourly_rate or 0) or float(rate.monthly_salary or 0)):
            fixed = (rate.pay_type or "hourly") == "fixed"
            out = [{"id": "", "effectiveDate": "", "payType": rate.pay_type or "hourly",
                    "base": float(rate.monthly_salary or 0) if fixed else float(rate.hourly_rate or 0),
                    "payBasis": "salary" if fixed else "hourly", "currency": rate.currency or "USD",
                    "overtimeRule": rate.overtime_rule or "ca", "changedBy": rate.updated_by or "",
                    "changedAt": rate.updated_at or ""}]
    return list(reversed(out))


def rate_history_out(db: Session, emp: NexusEmployee) -> list:
    """The History table on Pay & Benefits: newest first. With no rows yet,
    the current PayrollRate is shown as the "since always" entry."""
    if not emp or not emp.work_email:
        return []
    rows = _rate_history_rows(db, emp.work_email)
    rate = None if rows else db.query(PayrollRate).filter(PayrollRate.employee_email == emp.work_email.lower()).first()
    return rate_history_list(rows, rate)


class RevealIn(BaseModel):
    what: str                    # nationalId | docNumber | bank
    id:   Optional[str] = ""     # which bank account


@router.post("/employees/{eid}/reveal")
def reveal_number(eid: str, body: RevealIn, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """The whole National ID, right-to-work document number or one bank account
    number, on a press of Show (Neil, 12/29/2026). Each one is recorded before
    it is answered. The ID and the document are for whoever edits the record in HR's own view; an account number is pay:
    the Pay & Benefits grant and the fresh sign-in."""
    people_guard.refuse_acting(user, "Showing a number")
    if body.what not in person_secrets.SHOWN:
        raise HTTPException(400, "Nothing to show")
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    scope = hr.hr_scope(user, db)
    hr._assert_scope(row, scope)
    if body.what == "bank":
        if is_team_scope(scope) or not hr._has_comp(user, db):
            raise HTTPException(403, "Pay & Benefits access is needed to show an account number")
        require_stepup(user, db)
        value = person_secrets.bank_number(row, body.id or "")
    else:
        import auth
        if is_team_scope(scope) or not (int(user.get("level", 0) or 0) >= auth._LEVELS["administrator"]
                                        or auth._module_level(user["email"], "hr", db) >= 2):
            raise HTTPException(403, "Only HR shows this number")
        value = (person_secrets.doc_number if body.what == "docNumber" else person_secrets.national_id)(row)
    if not value:
        raise HTTPException(404, "No number on file")
    person_secrets.note_shown(db, user, row, body.what)
    return JSONResponse({"value": value}, headers={"Cache-Control": "no-store"})   # never kept by a cache


PAY_ON_FILE = ("Their pay changes through Change Pay on their profile - it sends the letter "
               "they sign and keeps the history. Everything else here can still be saved.")
# What locks with the amount once pay is on file (Neil, 12/29/2026; PayTab.jsx LOCKED_WITH_PAY).
_LOCKED_WITH_PAY = ("payBasis", "frequency", "currency")


@router.put("/employees/{eid}/compensation")
def save_compensation(eid: str, body: CompensationIn, user: dict = Depends(hr.require_hr_comp_write),
                      _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(row, hr.hr_scope(user, db))
    from own_pay import comp_pay_changed, refuse_own_pay
    if body.compensation is not None and comp_pay_changed(db, row, body.compensation):
        # Nobody sets their own pay (Oct 20); their bank details and an unchanged save stay open.
        refuse_own_pay(db, user, row.work_email, min_level=5, module_id="hr_comp")
    effective = ""
    if body.compensation is not None:
        incoming = dict(body.compensation or {})
        current = dict(row.compensation or {})
        eff_in = str(incoming.get("effectiveDate") or "").strip()
        if eff_in:
            # The rate history compares days as text, so it is STORED as
            # YYYY-MM-DD - a raw 11/05/2026 would sort before every day and
            # apply since always. MM/DD/YYYY, the format the message names, is
            # accepted and converted (People pass, 11/16/2026: the message
            # gave an example the check refused).
            for fmt in ("%Y-%m-%d", "%m/%d/%Y"):
                try:
                    eff_in = datetime.strptime(eff_in, fmt).strftime("%Y-%m-%d")
                    break
                except ValueError:
                    continue
            else:
                raise HTTPException(400, "Effective Date must be a date, e.g. 11/05/2026")
            incoming["effectiveDate"] = eff_in
        # Auto-snapshot the prior base into history when the base pay changes.
        old_base, new_base = str(current.get("base", "")), str(incoming.get("base", ""))
        # Pay on file changes only through Change Pay (Neil, 12/18/2026: "you cannot change someone's
        # pay ... it puts you through the signature"): a letter they sign, with the history. The first
        # pay ever entered for someone is still typed here, and so is everything else on this tab.
        if old_base.strip() and hr._pay_amount(old_base) != hr._pay_amount(new_base):
            raise HTTPException(409, PAY_ON_FILE)
        # Pay Basis, Pay Frequency and Currency lock with the amount (Neil,
        # 12/29/2026): the same pay paid monthly instead of every two weeks,
        # or in another currency, is a different pay. Against what is STORED:
        # a key the save leaves out keeps its stored value, and one the record
        # never had is not a change (the screen draws a default in its box).
        if old_base.strip():
            for key in _LOCKED_WITH_PAY:
                had = str(current.get(key) or "").strip()
                if key in incoming and had and str(incoming.get(key) or "").strip().lower() != had.lower():
                    raise HTTPException(409, PAY_ON_FILE)
                if key in current and (had or key not in incoming):
                    incoming[key] = current[key]   # exactly as stored, whatever letters were sent
        # Pay history is the server's (People review, 12/29/2026): whatever
        # `history` a save carries is ignored, the stored one is built on.
        history = list(current.get("history") or [])
        if old_base and old_base != new_base:
            history.insert(0, {
                "base": current.get("base", ""), "currency": current.get("currency", ""),
                "payBasis": current.get("payBasis", ""), "effectiveDate": current.get("effectiveDate", ""),
                "changedAt": datetime.now(timezone.utc).isoformat(), "changedBy": user["email"],
            })
        incoming["history"] = history
        # A save of the pay record keeps the GSTIN it did not mention.
        if "gstin" not in incoming and current.get("gstin"):
            incoming["gstin"] = current["gstin"]
        row.compensation = incoming
        effective = str(incoming.get("effectiveDate") or "")
    gstin_in = body.gstin if body.gstin is not None else (row.compensation or {}).get("gstin")
    gstin = hr._norm_gstin(gstin_in)   # 400 before anything is committed
    if gstin != ((row.compensation or {}).get("gstin") or ""):
        comp = dict(row.compensation or {})
        if gstin:
            comp["gstin"] = gstin
        else:
            comp.pop("gstin", None)
        row.compensation = comp
    if body.pan is not None:
        # One PAN per person: Compliance and Pay & Benefits edit the same field.
        compliance = hr._norm_compliance({**(row.compliance or {}), "pan": body.pan})   # 400 before any commit
        if compliance != (row.compliance or {}):
            row.compliance = compliance
    if body.bank is not None:
        # An account on file keeps its number unless a new one was typed; every
        # number is kept sealed (Neil, 12/29/2026, person_secrets.py).
        try:
            row.bank = person_secrets.bank_in(row.bank, body.bank)
        except ValueError as e:
            raise HTTPException(400, str(e))
    row.updated_at = datetime.now(timezone.utc).isoformat()
    if body.compensation is not None:
        # Pay priced per day: keep what was paid before this change (backfill),
        # then record this change from its effective date.
        ensure_rate_history(db, row.work_email, by=user["email"])
        sync_rate_from_comp(db, row)   # keep the timecard pay rate in step with this record
        db.flush()
        append_rate_history(db, row, effective, by=user["email"])
    db.commit()
    return {"compensation": row.compensation or {}, "bank": person_secrets.bank_out(row.bank),
            "gstin": (row.compensation or {}).get("gstin", ""), "pan": (row.compliance or {}).get("pan", ""),
            "payroll": payroll_fields(db, row), "rateHistory": rate_history_out(db, row)}


# ── Workers' comp rate (Charmi, 10/27 call, item 14) ─────────────────────────
# A percent of gross wages per person, in force from its year until a later
# year has its own (models.WorkersCompRate: append-only, the newest entry for a
# year wins, every earlier one stays as the history). Accounting >
# Compensation charges rate x gross wages for each year of its period. The pay
# record's grant: hr_comp viewers read, editors (HR and payroll) add a rate.
# ratePct is the insurer's "rate per $100 of remuneration" (the same number as
# a percent of wages); classCode / state / description are the insurer's class
# (Charmi / Neil, 11/05/2026).
class WorkersCompIn(BaseModel):
    year:        int
    ratePct:     float
    note:        Optional[str] = ""
    classCode:   Optional[str] = ""
    state:       Optional[str] = ""
    description: Optional[str] = ""


def workers_comp_out(db: Session, employee_id: str) -> dict:
    """{rates: the one in force per year, newest year first; history: every entry}."""
    from models import WorkersCompRate
    rows = (db.query(WorkersCompRate).filter(WorkersCompRate.employee_id == employee_id)
            .order_by(WorkersCompRate.effective_year.desc(), WorkersCompRate.set_at.desc()).all())
    history = [{"year": r.effective_year, "ratePct": r.rate_pct, "classCode": r.class_code or "", "state": r.state or "",
                "description": r.description or "", "note": r.note or "", "setBy": r.set_by or "", "setAt": r.set_at or ""} for r in rows]
    rates, seen = [], set()
    for h in history:
        if h["year"] not in seen:
            seen.add(h["year"])
            rates.append(h)
    return {"rates": rates, "history": history}


@router.get("/employees/{eid}/workers-comp")
def get_workers_comp(eid: str, user: dict = Depends(hr.require_hr_comp_read),
                     _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(row, hr.hr_scope(user, db))
    return workers_comp_out(db, row.id)


@router.post("/employees/{eid}/workers-comp")
def add_workers_comp(eid: str, body: WorkersCompIn, user: dict = Depends(hr.require_hr_comp_write),
                     _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    from models import WorkersCompRate
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(row, hr.hr_scope(user, db))
    now = datetime.now(timezone.utc)
    if not 2000 <= body.year <= now.year + 1:
        raise HTTPException(400, f"Pick a year from 2000 to {now.year + 1}.")
    if not 0 <= body.ratePct <= 100:   # NaN fails both sides too
        raise HTTPException(400, "The workers' comp rate is per $100 of wages, from 0 to 100.")
    state = (body.state or "").strip().upper()
    if state and not re.fullmatch(r"[A-Z]{2}", state):
        raise HTTPException(400, "The state is its two-letter code, e.g. CA.")
    class_code = (body.classCode or "").strip()
    if class_code and not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z.\-]{0,19}", class_code):
        raise HTTPException(400, "The class code is letters, digits and hyphens, e.g. 8810 or 9015-1.")
    db.add(WorkersCompRate(id=str(uuid.uuid4()), employee_id=row.id, effective_year=body.year, rate_pct=round(body.ratePct, 4),
                           class_code=class_code, state=state, description=(body.description or "").strip()[:300],
                           note=(body.note or "").strip()[:200], set_by=user["email"], set_at=now.isoformat()))
    db.commit()
    return workers_comp_out(db, row.id)
