"""California vacation, 2027 policy (Neil, 12/29/2026: "as it relates to
californian employees only"). docs/CA-Vacation.md is the whole policy.

California employees regularly scheduled 40 hours a week only. Sick time, India and every other state
stay on leave_balances.py exactly as they were, and so does California until
the first effective date saved in "leave.caVacation" - with nothing saved,
nothing here runs.

How it works: a balance is worked out period by period from the effective date
(statement), compared with what the ledger already holds, and only the
DIFFERENCE is written (sync). So a corrected Time Sheet or hire date is
recalculated from its period forward by running the same thing again, and no
row is ever edited or deleted: rows written here are `sealed`, which the
database itself refuses to change (main.py, leave_ledger_sealed_*).

  - Hourly and salaried non-exempt: earned on the regular hours WORKED
    (Neil's correction, 12/29/2026: never overtime, vacation, holidays or sick
    time), plus hours HR adds for leave the law counts, once HR finalizes the
    Time Sheet. An unlocked one keeps what it posted until it
    is finalized again.
  - Exempt: earned by the pay period whatever the hours, posted when the
    period ends. Vacation used is what is on the Time Sheet or, as most have
    none, their approved vacation requests.

Exact fractions inside; 8 decimals on the ledger; people see hours and minutes.
The RATE is the one QuickBooks can hold (Neil, 12/30/2026, so its paystubs and
Nexus agree with no upkeep): whole seconds an hour (leave_balances.qb_hourly),
whole minutes a paycheck for exempt people (per_paycheck).
"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal
from fractions import Fraction

from sqlalchemy.orm import Session

import job_switch
import leave_balances as lb
import models

KEY = "leave.caVacation"
REF = "cav"
# What the Settings form starts from. Never read by the calculation: only a
# saved row is in force.
TEMPLATE = {
    "effectiveDate": "2027-02-01", "annualRegularHours": 2080, "capMultiplier": 1.5,
    "companyScheduledNoticeDays": 90, "payPeriodsPerYear": 26,
    "levels": [{"fromYears": 1, "annualHours": 40, "warningHours": 50},
               {"fromYears": 3, "annualHours": 80, "warningHours": 100},
               {"fromYears": 5, "annualHours": 120, "warningHours": 150}],
}
_EPS = Fraction(1, 2_000_000)


def _f(v) -> Fraction:
    return Fraction(str(v or 0))


def _us(day: str) -> str:
    return f"{day[5:7]}/{day[8:10]}/{day[:4]}"


# ── Settings ────────────────────────────────────────────────────────────────

def clean(cfg: dict) -> dict:
    """One dated policy, checked. Raises ValueError with words for HR."""
    try:
        day = date.fromisoformat(str((cfg or {}).get("effectiveDate") or "")[:10]).isoformat()
    except ValueError:
        raise ValueError("Pick the date this takes effect.")
    num = lb._num
    levels = [{"fromYears": int(num(x.get("fromYears"), 1, 60)), "annualHours": num(x.get("annualHours"), 0, 2000),
               "warningHours": num(x.get("warningHours"), 0, 5000)} for x in (cfg.get("levels") or [])]
    levels.sort(key=lambda x: x["fromYears"])
    if not levels or len({x["fromYears"] for x in levels}) != len(levels):
        raise ValueError("Add at least one service level, each starting in a different year.")
    out = {"effectiveDate": day, "annualRegularHours": num(cfg.get("annualRegularHours"), 1, 5000),
           "capMultiplier": num(cfg.get("capMultiplier"), 1, 10),
           "companyScheduledNoticeDays": int(num(cfg.get("companyScheduledNoticeDays"), 0, 365)),
           "payPeriodsPerYear": int(num(cfg.get("payPeriodsPerYear"), 1, 53)), "levels": levels}
    if any(x["warningHours"] > float(cap_of(out, x)) for x in levels):
        raise ValueError("A warning level cannot be above its cap.")
    return out


def configs(db: Session) -> list:
    """Every saved policy, oldest first; [] = the 2027 policy is not on."""
    import request_memo
    try:
        rows = json.loads(request_memo.get(db, KEY, lambda: lb._setting(db, KEY)) or "[]")
    except ValueError:
        rows = []
    return sorted((r for r in rows if isinstance(r, dict) and r.get("effectiveDate")), key=lambda r: r["effectiveDate"])


def save_config(db: Session, cfg: dict, by: str, today: str) -> list:
    """Add or replace the policy of one effective date. One already in force
    is never rewritten - a change gets a date of its own."""
    new = clean(cfg)
    if new["effectiveDate"] <= today:
        raise ValueError("Pick a date after today. A policy already in force is not changed - save a new one with its own date.")
    rows = [r for r in _locked_configs(db) if r["effectiveDate"] != new["effectiveDate"]] + [new]
    rows.sort(key=lambda r: r["effectiveDate"])
    lb._put_setting(db, KEY, json.dumps(rows), by)
    return rows


def _locked_configs(db: Session) -> list:
    """configs, read under the row lock: what a save changes."""
    import request_memo
    import scoped_settings
    scoped_settings.lock_row(db, KEY)
    request_memo.clear(db)
    return configs(db)


def ahead(db: Session, today: str) -> list:
    """The start dates still to come - the policies that can be withdrawn."""
    return [r["effectiveDate"] for r in configs(db) if r["effectiveDate"] > today]


def withdraw_config(db: Session, day: str, by: str, today: str) -> list:
    """Take back a policy that has not started. Nothing was earned under it,
    so no ledger row is touched; one in force is never withdrawn."""
    rows = _locked_configs(db)
    if not any(r["effectiveDate"] == day for r in rows):
        raise ValueError("That policy is not saved any more.")
    if day <= today:
        raise ValueError("This policy is already in force, so it cannot be withdrawn. Save a new one with its own date.")
    rows = [r for r in rows if r["effectiveDate"] != day]
    lb._put_setting(db, KEY, json.dumps(rows), by)
    return rows


def config_on(cfgs: list, day: str) -> dict | None:
    return next((c for c in reversed(cfgs) if c["effectiveDate"] <= day), None)


def level_on(cfg: dict, start: date, day: date) -> dict:
    """The service level on a day. The first year has no hours and no cap."""
    out = {"fromYears": 0, "annualHours": 0, "warningHours": 0}
    for x in cfg["levels"]:
        if day >= lb._anniversary(start, x["fromYears"]):
            out = x
    return out


def cap_of(cfg: dict, level: dict) -> Fraction:
    return _f(level["annualHours"]) * _f(cfg["capMultiplier"])


# ── Who it covers ───────────────────────────────────────────────────────────
# NexusEmployee.vacation_class is a dated list, because the record itself only
# knows today: {"k": "exempt" | "eligible" | "ca" | "40h", "from": day ('' =
# always), "v": bool, "by", "at", "note"}. "40h" is HR's answer to "regularly
# scheduled 40 hours a week?"; with none, Full Time on the record means yes, as
# Nexus keeps no weekly hours. {"k": "hours", "v": 8} adds hours worked on one
# day, for leave the law counts (organ or bone marrow donor leave).

WHERE = "By where they work"


def is_ca(db: Session, emp) -> bool:
    """An employee who works in California, however they sign in: some of ours
    are guests in Microsoft (Neil, 12/31/2026: "it doesn't matter that they are
    external"). Never a contractor."""
    import employee_handbook
    return (emp is not None and (emp.employment_type or "") != "contractor"
            and employee_handbook.works_in_ca(db, emp))


def _eligible_now(db: Session, emp, day: str) -> bool:
    said = _value_on(emp.vacation_class or [], "40h", day)
    full = (emp.employment_type or "full_time") == "full_time" if said is None else said
    if not full or emp.employment_type == "contractor" or lb.benefit_exempt(emp):
        return False
    return (lb.policy_for(db, emp.work_email, emp).get("vacation") or {}).get("method") == "per_hour"


def _value_on(log: list, k: str, day: str):
    """The answer in force on a day; None = never said."""
    hit = None
    for e in log or []:
        if e.get("k") == k and (e.get("from") or "") <= day and (hit is None or (e.get("from") or "") >= (hit.get("from") or "")):
            hit = e
    return None if hit is None else bool(hit["v"])


def set_class(emp, k: str, v: bool, from_day: str, by: str, note: str = "") -> None:
    emp.vacation_class = [*(emp.vacation_class or []), {"k": k, "from": from_day, "v": bool(v), "by": by,
                                                        "at": lb._now(), "note": (note or "")[:300]}]


def set_schedule(db: Session, emp, forty: bool, from_day: str, by: str, note: str) -> None:
    """HR's answer on the 40-hour schedule, and what it makes of them."""
    if from_day and _value_on(emp.vacation_class or [], "eligible", from_day) is None:
        set_class(emp, "eligible", _eligible_now(db, emp, from_day), "", "system")   # the days before keep theirs
    set_class(emp, "40h", forty, from_day, by, note)
    set_class(emp, "eligible", _eligible_now(db, emp, from_day), from_day, by, note)


def added_hours(log: list, day: str) -> Fraction:
    """Hours HR added to one day for leave the law counts as worked."""
    return sum((_f(e.get("v")) for e in log or [] if e.get("k") == "hours" and e.get("from") == day), Fraction(0))


def add_hours(db: Session, emp, day: str, hours: float, by: str, note: str) -> None:
    """Count `hours` as worked on a day; a negative number corrects. Raises
    ValueError with words for HR."""
    log = emp.vacation_class or []
    if not governed(db, emp.work_email, emp)(day):
        raise ValueError("The California vacation policy does not cover this person on that day.")
    if _value_on(log, "exempt", day):
        raise ValueError("An exempt person earns a fixed amount each pay period, so hours are not added.")
    if not hours or not 0 <= added_hours(log, day) + _f(hours) <= 12:
        raise ValueError("Enter the regular hours for that one day, up to 12.")
    emp.vacation_class = [*log, {"k": "hours", "from": day, "v": hours, "by": by, "at": lb._now(), "note": note[:300]}]


def _track(db: Session, emp, today: str) -> None:
    """Keep today's answers: the first says "since always", a change starts
    today (HR can date it back)."""
    log = emp.vacation_class or []
    for k, now in (("ca", is_ca(db, emp)), ("eligible", _eligible_now(db, emp, today))):
        was = _value_on(log, k, today)
        if was is None or was != now:
            # A guest was written down as "not California" because of how they
            # sign in. That was never so, so the answer is put right from the
            # start, not from today. Answers given since carry WHERE.
            wrong = (k == "ca" and now and (emp.identity_type or "internal") != "internal"
                     and all(e.get("by") == "system" and not e.get("v") and e.get("note") != WHERE for e in log if e.get("k") == "ca"))
            set_class(emp, k, now, "" if was is None or wrong else today, "system", WHERE if k == "ca" else "")


def governed(db: Session, email: str, emp=None):
    """day -> does the 2027 policy decide this person's vacation on that day?"""
    cfgs = configs(db)
    emp = emp or (lb.employee(db, email) if cfgs else None)
    if not cfgs or emp is None:
        return lambda day: False
    first, log = cfgs[0]["effectiveDate"], emp.vacation_class or []
    now = is_ca(db, emp) if not any(e.get("k") == "ca" for e in log) else False

    def on(day: str) -> bool:
        said = _value_on(log, "ca", day)
        return day >= first and (now if said is None else said)
    return on


def _last_day(db: Session, emp) -> str:
    """Their last day when they are leaving or left ('' = staying). An exit
    from before they were hired again is not this one."""
    import exit_statement
    ex = exit_statement.exit_of(db, emp)
    day = (ex or {}).get("lastDay") or ""
    return day if day >= (emp.start_date or "")[:10] else ""


# ── The arithmetic (docs/CA-Vacation.md, "Calculation") ─────────────────────

def per_paycheck(annual, periods) -> Fraction:
    """What an exempt person earns in a full pay period, to the whole minute
    QuickBooks is given (120 h a year = 4:37)."""
    return Fraction(round(_f(annual) * 60 / _f(periods)), 60)


def credit(opening: Fraction, earned: Fraction, used: Fraction, cap: Fraction, waiver: bool) -> Fraction:
    """What a period adds. The cap only ever limits new hours."""
    return earned if waiver else min(earned, max(Fraction(0), cap - (opening - used)))


def payout(hours, rate) -> Decimal:
    """Final pay: the unrounded hours x the unrounded rate, to the cent."""
    x = max(Fraction(0), _f(hours)) * (rate if isinstance(rate, Fraction) else _f(rate))
    return (Decimal(x.numerator) / Decimal(x.denominator)).quantize(Decimal("0.01"), ROUND_HALF_UP)


# ── What was worked ───────────────────────────────────────────────────────────

def _finals(db: Session, email: str, since: str) -> list:
    return (db.query(models.TimeApproval)
            .filter(models.TimeApproval.employee_email == email, models.TimeApproval.kind == "final",
                    models.TimeApproval.revoked == 0, models.TimeApproval.period_end >= since).all())


def _card(db: Session, email: str, ps: str, pe: str, fixed: bool) -> dict:
    from routers import timeclock as tc
    return {x["date"]: [x.get("regMin") or 0, x.get("vacationMin") or 0]
            for x in tc._compute_timecard(db, email, ps, pe, round_min=0 if fixed else None).get("days") or []}


def _planned_hours(db: Session, email: str, ps: str, pe: str, today: date, planned: tuple, fixed: bool, full: float) -> dict:
    """The same for a period not finalized yet: the Time Sheet so far, then a
    full day for every working day ahead, less the time off booked."""
    from routers import timeclock as tc
    now, (vac, unpaid) = today.isoformat(), planned
    past = min(pe, (today - timedelta(days=1)).isoformat())
    days = _card(db, email, ps, past, fixed) if ps <= past else {}
    off = {k for k, h in tc._company_holidays_for_employee(db, email, ps, pe).items() if h.get("type") == "mandatory"}
    d, end = date.fromisoformat(ps), date.fromisoformat(pe)
    while d <= end:
        ds, away = d.isoformat(), float(vac.get(d.isoformat(), 0)) * 60
        if ds < now:
            reg, used = days.get(ds, [0, 0])
            days[ds] = [reg, max(used, away)]
        elif d.weekday() < 5 and ds not in off and ds not in unpaid:
            days[ds] = [max(0.0, full * 60 - away), away]
        d += timedelta(days=1)
    return days


def _worked_hours(db: Session, email: str, ps: str, pe: str, finals: list, kept: dict, fixed: bool) -> dict | None:
    """{day: [regular minutes worked, vacation minutes]} of a finalized period,
    or None while any of it is not finalized. Worked at straight time only:
    never overtime, sick, personal, vacation or a holiday not worked. Read
    from the card once per finalize, then kept: a finalized card is locked."""
    mine = [r for r in finals if r.period_start <= pe and r.period_end >= ps]
    d, end = date.fromisoformat(ps), date.fromisoformat(pe)
    while d <= end:
        if not any(r.period_start <= d.isoformat() <= r.period_end for r in mine):
            return None
        d += timedelta(days=1)
    source = ",".join(sorted(r.id for r in mine))
    row = kept.get(ps)
    if row is not None and row.source == source:
        return row.days
    days = _card(db, email, ps, pe, fixed)
    if row is None:
        row = kept[ps] = models.VacationPeriodHours(id=f"{email}:{ps}", employee_email=email, period_start=ps)
        db.add(row)
    row.source, row.days, row.updated_at = source, days, lb._now()
    return days


def _requests(db: Session, email: str, since: str, hours_per_day: float, statuses=("approved",), extra=None) -> tuple:
    """({day: approved vacation hours}, {full days of unpaid leave}) - how an
    exempt person's time off reaches the balance. Only a request that says
    Unpaid (or protected leave they chose to take unpaid) is unpaid leave. One
    that says how it is split (leave_balances.split_of) fills its days with the
    sick hours, then vacation; a day with neither is unpaid."""
    import bereavement
    import timeoff_recommend
    vac, unpaid, memo = {}, set(), timeoff_recommend.Memo(db)
    rows = (db.query(models.TimeOffRequest)
            .filter(models.TimeOffRequest.employee_email == email, models.TimeOffRequest.status.in_(statuses),
                    models.TimeOffRequest.end_date >= since).all())
    if extra is not None:      # a request being filed or decided, counted once
        rows = [r for r in rows if r.id != extra.id] + [extra]
    for r in rows:
        kind, part = bereavement.draw_type(r), bool(r.start_time and r.end_time)
        split = lb.split_of(r)
        if split:
            sick, vacation = _f(split.get("sick")), _f(split.get("vacation"))
            each = _f(lb.request_hours(r, hours_per_day) if part else hours_per_day)
            for ds in timeoff_recommend.working_days(db, r, memo):
                s = min(each, sick)
                v = min(each - s, vacation)
                sick, vacation = sick - s, vacation - v
                if v:
                    vac[ds] = vac.get(ds, Fraction(0)) + v
                elif not s and not part:
                    unpaid.add(ds)
        elif lb.bucket_of(kind) == "vacation":
            each = lb.request_hours(r, hours_per_day) if part else hours_per_day
            for ds in timeoff_recommend.working_days(db, r, memo):
                vac[ds] = vac.get(ds, Fraction(0)) + _f(each)
        elif not part and ("unpaid" in kind.lower() or (r.leave_kind and not r.pay_with)):
            unpaid.update(timeoff_recommend.working_days(db, r, memo))
    return vac, unpaid


# ── The statement ───────────────────────────────────────────────────────────

def statement(db: Session, email: str, today: date, emp=None, final: bool = False,
              through: str = "", extra=None, statuses=("approved", "pending")) -> dict | None:
    """Every pay period since the policy began, worked out from nothing but
    the records: {opening, balance, periods: [...], missing}. None = the
    policy does not reach this person (yet). `final`: include the period of
    their last day before it closes. `through`: also look ahead to that day -
    Time Sheets not finalized as they stand, then regular weeks less the time
    off booked (requests in `statuses`, plus `extra`); a period that would
    spend more than it starts with says so in `short`. Never written."""
    from routers import timeclock as tc
    email = (email or "").strip().lower()
    emp = emp or lb.employee(db, email)
    cfgs = configs(db)
    if emp is None or not cfgs or lb._start(emp) is None:
        return None
    cut = lb.cutover_for(db, email, emp)
    if not cut or today.isoformat() < cfgs[0]["effectiveDate"]:
        return None
    start, log, on = lb._start(emp), emp.vacation_class or [], governed(db, email, emp)
    eligible_now = _eligible_now(db, emp, today.isoformat())
    rows = [r for r in lb._rows(db, email) if r.bucket == "vacation" and lb._after_cut(r, cut)]
    # A final payout closes the account: someone hired again starts after it.
    paid_out = max((r.effective_date for r in rows if r.kind == "payout"), default="")
    begin = max(cfgs[0]["effectiveDate"], (date.fromisoformat(max(cut, paid_out)) + timedelta(days=1)).isoformat())
    if start.isoformat() > begin:
        begin = start.isoformat()
    full = float(lb.policy_for(db, email, emp).get("hoursPerDay") or 8)
    last = _last_day(db, emp)
    posted, other, opening = {}, [], lb.lined_up(rows)
    for r in rows:
        ref = r.ref_id or ""
        if (r.effective_date or "") < begin:
            opening += _f(r.hours)
        elif ref.startswith(f"{REF}:"):
            cur = posted.setdefault(ref[len(REF) + 1:], {"accrual": Fraction(0), "used": Fraction(0)})
            cur[r.kind] += _f(r.hours)
        else:
            other.append(r)
    fixed = tc._pay_type(db, email) == "fixed"
    finals = _finals(db, email, begin)
    kept = {r.period_start: r for r in db.query(models.VacationPeriodHours)
            .filter(models.VacationPeriodHours.employee_email == email).all()}
    waivers = db.query(models.VacationWaiver).filter(models.VacationWaiver.employee_email == email).all()
    requested = None
    planned = _requests(db, email, begin, full, statuses, extra) if through else None
    if through:                # earned under the old rules, on a Time Sheet not finalized yet
        opening += sum((_f(e["hours"]) for op in lb.open_periods(db, email, cut, today, preview=True)
                        for e in op.get("entries") or [] if e["bucket"] == "vacation"), Fraction(0))
    out = {"email": email, "begin": begin, "opening": opening, "periods": [], "missing": ""}
    balance, ps = opening, tc._pay_period(begin)[0]
    while True:
        pe = (date.fromisoformat(ps) + timedelta(days=tc._PAYPERIOD_DAYS - 1)).isoformat()
        closed = pe < today.isoformat() or (last and last < today.isoformat())
        ahead = bool(through) and not closed
        if not closed and not (final and last and ps <= last) and not (ahead and ps <= through):
            break
        if last and ps > last and not any((r.effective_date or "") >= ps for r in other) and ps not in posted:
            break
        moved = sum((_f(r.hours) for r in other if ps <= r.effective_date <= pe), Fraction(0))
        balance += moved
        days = [(date.fromisoformat(ps) + timedelta(days=i)) for i in range(tc._PAYPERIOD_DAYS)]
        weekdays = sum(1 for d in days if d.weekday() < 5)
        days = [d for d in days if begin <= d.isoformat() and (not last or d.isoformat() <= last) and on(d.isoformat())]
        was = posted.get(ps, {"accrual": Fraction(0), "used": Fraction(0)})
        p = {"start": ps, "end": pe, "opening": balance, "earned": Fraction(0), "used": Fraction(0), "cap": Fraction(0),
             "short": Fraction(0), "warning": 0, "waiver": False, "pending": "", "posted": was, "date": days[-1].isoformat() if days else pe}
        if days:
            cfg = config_on(cfgs, days[-1].isoformat())
            level = level_on(cfg, start, days[-1])
            p.update(cap=cap_of(cfg, level), warning=level["warningHours"], annual=level["annualHours"],
                     waiver=any(w.status in ("active", "ended") and (w.starts_on or "") <= pe and (not w.ends_on or w.ends_on >= ps) for w in waivers))
            exempt = {d: _value_on(log, "exempt", d.isoformat()) for d in days}
            if not fixed:      # paid by the hour is never exempt; a salary has to be said
                exempt = {d: bool(v) for d, v in exempt.items()}
            if None in exempt.values():
                p["pending"] = out["missing"] = "exempt"
            hours = None if p["pending"] else _worked_hours(db, email, ps, pe, finals, kept, fixed)
            if not p["pending"] and hours is None and not all(exempt.values()):
                ahead = ahead or bool(through)
                if ahead:
                    hours = _planned_hours(db, email, ps, pe, today, planned, fixed, full)
                else:
                    p["pending"] = "timesheet"
            if not p["pending"]:
                if any(exempt.values()) and requested is None:
                    requested = _requests(db, email, begin, full)
                off = planned if ahead else requested
                for d in days:
                    ds = d.isoformat()
                    reg, vac = (hours or {}).get(ds, [0, 0])
                    c = config_on(cfgs, ds)
                    said = _value_on(log, "eligible", ds)
                    annual = _f(level_on(c, start, d)["annualHours"]) if (eligible_now if said is None else said) else 0
                    if exempt[d]:
                        p["used"] += max(_f(vac) / 60, off[0].get(ds, Fraction(0)))
                        if d.weekday() < 5 and ds not in off[1]:
                            p["earned"] += per_paycheck(annual, c["payPeriodsPerYear"]) / weekdays
                    else:
                        p["used"] += _f(vac) / 60
                        regular_hours_worked = _f(reg) / 60 + added_hours(log, ds)
                        p["earned"] += regular_hours_worked * lb.qb_hourly(annual, c["annualRegularHours"])
                if ahead:
                    p["short"] = max(Fraction(0), p["used"] - balance)
                elif all(exempt.values()):   # an exempt person never goes below zero
                    p["used"] = min(p["used"], max(Fraction(0), balance + p["earned"]))
        if p["pending"]:                     # not finalized (again) yet: what it posted stands
            p["used"], p["credited"] = -was["used"], was["accrual"]
        else:
            p["credited"] = credit(balance, p["earned"], p["used"], p["cap"], p["waiver"])
        balance += p["credited"] - p["used"]
        p["closing"] = balance
        p["crossed"] = [k for k, at in (("warning", p["warning"]), ("cap", p["cap"])) if at and p["opening"] < at <= balance]
        out["periods"].append(p)
        ps = (date.fromisoformat(pe) + timedelta(days=1)).isoformat()
    out["balance"] = balance
    return out


# ── Writing ─────────────────────────────────────────────────────────────────

def _drop_old_rule_rows(db: Session, email: str, on, by: str) -> None:
    """A Time Sheet finalized before Nexus knew the person was covered left
    rows under the old rules for days this policy decides: write that sheet
    again, which now leaves those days out."""
    stale = {r.ref_id for r in lb._rows(db, email) if r.bucket == "vacation" and r.kind in ("accrual", "used")
             and not r.sealed and on(r.effective_date or "")}
    for a in (db.query(models.TimeApproval).filter(models.TimeApproval.id.in_(stale)).all() if stale else []):
        lb.record_period(db, email, a.period_start, a.period_end, a.id, by)
    if stale:
        db.flush()


def sync(db: Session, email: str, by: str = "system", today: date | None = None) -> int:
    """Bring one person's ledger to what the statement says, by adding rows
    for the difference. Run again it adds nothing. The caller commits."""
    email = (email or "").strip().lower()
    cfgs = configs(db)
    if not cfgs:
        return 0
    today = today or lb._today(db, email)
    if today.isoformat() < cfgs[0]["effectiveDate"]:
        return 0
    emp = (db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).with_for_update().first())
    if emp is None:
        return 0
    if (emp.status or "") != "offboarded":
        _track(db, emp, today.isoformat())
    db.flush()
    _drop_old_rule_rows(db, email, governed(db, email, emp), by)
    st = statement(db, email, today, emp)
    n = 0
    for p in (st or {}).get("periods", []):
        span = f"{_us(p['start'])} - {_us(p['end'])}"
        for kind, want, label in (("accrual", p["credited"], "Earned"), ("used", -p["used"], "Vacation used")):
            delta = want - p["posted"][kind]
            if abs(delta) < _EPS:
                continue
            note = (f"Correction to pay period {span} ({label.lower()})" if p["posted"][kind]
                    else f"{label} in pay period {span}"
                    + (f" at {p['annual']:g} h a year" if kind == "accrual" else "")
                    + (", stopped at the cap" if kind == "accrual" and p["credited"] < p["earned"] else ""))
            lb.add_entry(db, email, "vacation", float(delta), kind, p["date"], note, by or "system",
                         f"{REF}:{p['start']}", sealed=True)
            n += 1
    if st is not None:
        import ca_vacation_flow
        ca_vacation_flow.notify(db, emp, st, today)
    return n


def readiness(db: Session) -> list:
    """US staff on a 40-hour schedule and what still stops the policy for each: no hire
    date, not known to be in California, no exempt answer for a salary, an
    overtime rule that would count daily overtime as regular hours, no balance
    start date."""
    import ca_breaks
    import leave_year_end
    from routers import timeclock as tc
    out = []
    rules = {(e or "").lower(): r or "ca" for e, r in db.query(models.PayrollRate.employee_email, models.PayrollRate.overtime_rule).all()}
    for emp in leave_year_end.people(db):
        em = (emp.work_email or "").lower()
        if not _eligible_now(db, emp, "9999-12-31") or ca_breaks.country_of(db, em, emp) not in ("", "US", "USA"):
            continue
        fixed, ca = tc._pay_type(db, em) == "fixed", is_ca(db, emp)
        exempt = _value_on(emp.vacation_class or [], "exempt", "9999-12-31")
        out.append({"email": em, "name": f"{emp.first_name or ''} {emp.last_name or ''}".strip() or em,
                    "company": emp.company or "", "california": ca, "salaried": fixed, "exempt": exempt if fixed else False,
                    "missing": [k for k, bad in (("hireDate", lb._start(emp) is None), ("california", not ca),
                                                 ("exempt", fixed and exempt is None),
                                                 ("overtimeRule", not (fixed and exempt is not False) and rules.get(em, "ca") != "ca"),
                                                 ("startDate", not lb.cutover_for(db, em, emp))) if bad]})
    return out


_last_run = {"day": ""}


def run_due() -> dict | None:
    """The daily pass (hr_life_events.life_events_loop, in a thread): exempt
    periods that ended, and anything corrected since. One commit a person."""
    if job_switch.off("ca_vacation"):
        return None
    import ca_vacation_flow
    ca_vacation_flow.send_emails()
    day = datetime.now(timezone.utc).date().isoformat()
    if _last_run["day"] == day:
        return None
    import database
    db = database.SessionLocal()
    done = {"rows": 0, "failed": []}
    try:
        if configs(db):
            held = {(e or "").lower() for (e,) in db.query(models.LeaveLedgerEntry.employee_email).distinct().all()}
            emails = [e.lower() for e, st in db.query(models.NexusEmployee.work_email, models.NexusEmployee.status).all()
                      if e and (st in ("active", "onboarding") or e.lower() in held)]
            for em in emails:
                try:
                    done["rows"] += sync(db, em)
                    db.commit()
                except Exception as e:  # noqa: BLE001 - one person never stops the rest
                    db.rollback()
                    done["failed"].append({"email": em, "error": str(e)[:200]})
            ca_vacation_flow.daily(db, datetime.now(timezone.utc).date())
            db.commit()
        _last_run["day"] = day
        return done
    finally:
        db.close()
