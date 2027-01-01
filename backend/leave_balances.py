"""Paid leave balances - vacation and sick, in hours (Neil / Charmi call,
Oct 19 2026).

How a balance is made:
  * ONE import as of a cutover date (HR > Leave): what each person had left
    in QuickBooks on that day -> `opening` rows. Nothing shows to employees
    until HR sets the cutover.
  * From then on Nexus keeps it, from FINALIZED pay periods only
    (finalize_timecard calls record_period; unfinalize removes its rows):
      - vacation earned per hour worked (US), by years of service;
      - sick / vacation hours paid on the card are `used`.
  * Grants that are not earned per hour are computed, never stored:
      - sick, lump sum: e.g. California 5 days (40 h) once the person passes
        90 days, for the calendar year, use it or lose it (sick = personal);
      - vacation, on each work anniversary (India: 5 days after one year,
        10 after three).
  * HR adjustments are `adjust` rows with a note.

Policies are data (NexusSetting "leave.policies"): the defaults below come
from the call and HR can change them. A person gets their country's policy
(California = the 'ca' overtime rule on their pay rate, the same rule the
CA break features use) unless HR picked another on their row.

Nothing here changes pay. The timecard still pays what its Sick / Vacation
punches say; the balance is what the person has left.
"""
from __future__ import annotations

import copy
import json
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from fractions import Fraction

from sqlalchemy.orm import Session

import models

POLICIES_KEY = "leave.policies"
CUTOVER_KEY = "leave.cutover"
BUCKETS = ("vacation", "sick")
# What a per-hour vacation policy earns on (11/20/2026, Charmi: two balances
# did not match QuickBooks): "worked" = hours worked only (the 10/19
# call), "paid" = every paid hour, the sick and vacation hours on the Time
# Sheet included - what QuickBooks' accrual counts. A policy setting, never
# a code path per company.
BASES = ("worked", "paid")
# From this day vacation is not earned on overtime or double time (Charmi,
# 12/01/2026: "also not on OT ... effective from 11/29"). By DAY, so a period
# before it that is finalized or rebuilt later keeps what it earned then.
NO_OVERTIME_FROM = "2026-11-29"
# From this day Nexus earns vacation at the rate QuickBooks can hold (Neil,
# 12/30/2026: "set Nexus to round down to match ... I want less work on HR and
# accounting"). QuickBooks keeps the rate in whole seconds, so 80 h a year is
# 0:02:18 an hour there, not 2 min 18.46 s, and the two drifted by minutes. By
# DAY, the first pay period after the balances were lined up once: a period
# before it that is finalized or rebuilt later keeps the exact rate.
QB_RATE_FROM = "2026-12-27"

# Phase 1A of the Benefit Accrual roadmap (10/26/2026 plan doc). The ledger
# today has two first-class buckets - vacation and sick (BUCKETS). The plan
# calls for configurable leave types per policy (bereavement, jury duty,
# floating holidays, parental leave, comp time, ...). This file introduces
# the DATA for those types on each policy without changing the balance
# engine's behaviour; Phase 1B wires them into balances(), add_entry() and
# bucket_of(). Each extra type carries:
#   id              short slug, drawn against this id on the ledger
#   name            display name
#   paid            true | false
#   method          per_hour | per_period | lump | anniversary | tracked_only | none
#   waitingDays     days of employment before this type unlocks (0 = immediate)
#   annualHours     a lump method's grant per calendar year; 0 for others
#   balanceCapHours cap on the running balance (0 = uncapped)
#   carryoverMax    hours a year-end may carry over (0 = none, -1 = unlimited)
#   payoutOnTerm    true = owed at offboarding, in hours; false = forfeited
#   eligibleTypes   list from _EMP_TYPES; empty means the policy's own list
#   drawFromReasons short slugs the TimeOffRequest.type / timecard category
#                   match against to draw from this bucket. Phase 1B's
#                   bucket_of() reads this; today bucket_of() still uses
#                   keyword matching.
EXTRA_TYPE_METHODS = ("per_hour", "per_period", "lump", "anniversary", "tracked_only", "none")
# The US policies carry NO extra types by default (Neil, 11/02/2026: remove
# Bereavement, Floating Holiday and Jury Duty from the US leave card). The
# machinery stays - HR can still add types to a policy under People > Time >
# Time Off - these are only the out-of-the-box lists.
EXTRA_TYPE_DEFAULTS = {
    "us-ca": [],
    "us-other": [],
    "in": [
        {"id": "bereavement", "name": "Bereavement", "paid": True, "method": "lump",
         "waitingDays": 0, "annualHours": 24, "balanceCapHours": 24,
         "carryoverMax": 0, "payoutOnTerm": False, "eligibleTypes": [],
         "drawFromReasons": ["bereavement", "funeral"]},
    ],
    "none": [],
}

# The call (Oct 19 2026). Hours throughout; `unit` is only how it is shown.
DEFAULT_POLICIES = {
    "us-ca": {
        "id": "us-ca", "name": "US - California", "unit": "hours", "hoursPerDay": 8,
        "eligibleTypes": ["full_time"],
        # After 90 days of full-time employment, 5 days at once for the
        # calendar year; use it or lose it; sick and personal are one.
        "sick": {"method": "lump", "hours": 40, "afterDays": 90},
        # After one year, earned per hour worked: 1 week a year, 2 weeks after
        # 3 years, 3 weeks after 5 (the cap).
        "vacation": {"method": "per_hour", "baseHoursPerYear": 2080,
                     "tiers": [{"fromYears": 1, "hoursPerYear": 40},
                               {"fromYears": 3, "hoursPerYear": 80},
                               {"fromYears": 5, "hoursPerYear": 120}]},
    },
    "us-other": {
        "id": "us-other", "name": "US - Other States", "unit": "hours", "hoursPerDay": 8,
        "eligibleTypes": ["full_time"],
        # Texas was "two days" on the call but not confirmed - 0 until HR sets it.
        "sick": {"method": "lump", "hours": 0, "afterDays": 90},
        "vacation": {"method": "per_hour", "baseHoursPerYear": 2080,
                     "tiers": [{"fromYears": 1, "hoursPerYear": 40},
                               {"fromYears": 3, "hoursPerYear": 80},
                               {"fromYears": 5, "hoursPerYear": 120}]},
    },
    "in": {
        "id": "in", "name": "India", "unit": "days", "hoursPerDay": 8,
        "eligibleTypes": ["full_time"],
        # 3 paid days after 90 days, calendar year, use it or lose it.
        "sick": {"method": "lump", "hours": 24, "afterDays": 90},
        # 5 days on the first work anniversary, 10 from the third (the cap).
        "vacation": {"method": "anniversary",
                     "tiers": [{"fromYears": 1, "hoursPerYear": 40},
                               {"fromYears": 3, "hoursPerYear": 80}]},
    },
    "none": {
        "id": "none", "name": "No Paid Leave", "unit": "hours", "hoursPerDay": 8,
        "eligibleTypes": [],
        "sick": {"method": "none"},
        "vacation": {"method": "none"},
    },
}

_EMP_TYPES = ("full_time", "part_time", "contractor", "intern")


# ── Settings ─────────────────────────────────────────────────────────────────

def _setting(db: Session, key: str) -> str:
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == key).first()
    return (row.value if row else "") or ""


def _put_setting(db: Session, key: str, value: str, by: str) -> None:
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == key).first()
    if row is None:
        row = models.NexusSetting(key=key)
        db.add(row)
    row.value, row.updated_by, row.updated_at = value, by, _now()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _cutover_key(company_id: str = "") -> str:
    return f"{CUTOVER_KEY}:{company_id}" if company_id else CUTOVER_KEY


def _valid_day(v: str) -> str:
    v = (v or "").strip()[:10]
    try:
        date.fromisoformat(v)
        return v
    except ValueError:
        return ""


def cutover(db: Session, company_id: str = "") -> str:
    """The date balances start from ('' = not set up - nothing is shown).
    Per company since Oct 23 2026: a company's own date wins over the
    organization's; a company with none follows the organization's."""
    if company_id:
        own = _valid_day(_setting(db, _cutover_key(company_id)))
        if own:
            return own
    return _valid_day(_setting(db, CUTOVER_KEY))


def cutover_for(db: Session, email: str, emp=None) -> str:
    """The start date that applies to one person: their company's. A company
    with none (nor the organization) never hides a balance the person already
    has: their own opening balance's date counts (12/29/2026: a move to a
    company with no start date blanked the mover's balance)."""
    if emp is None:
        emp = employee(db, email)
    return cutover(db, (getattr(emp, "company", "") or "") if emp else "") or opening_day(_rows(db, email))


def opening_day(rows: list) -> str:
    """The day of a person's first imported opening balance ('' = none)."""
    return min((d for d in (_valid_day(r.effective_date) for r in rows if r.kind == "opening") if d), default="")


def company_cutovers(db: Session) -> dict:
    """{company id: its own start date} - only the companies with one."""
    rows = (db.query(models.NexusSetting)
            .filter(models.NexusSetting.key.like(f"{CUTOVER_KEY}:%")).all())
    out = {}
    for r in rows:
        co = r.key[len(CUTOVER_KEY) + 1:]
        d = _valid_day(r.value or "")
        if co and d:
            out[co] = d
    return out


def any_cutover(db: Session) -> bool:
    return bool(cutover(db)) or bool(company_cutovers(db))


def set_cutover(db: Session, day: str, by: str, company_id: str = "") -> None:
    date.fromisoformat(day)          # raises on a bad date
    _put_setting(db, _cutover_key(company_id), day, by)


def clear_cutover(db: Session, company_id: str) -> bool:
    """Drop a company's own start date so it follows the organization's."""
    if not company_id:
        return False
    row = db.get(models.NexusSetting, _cutover_key(company_id))
    if row is None:
        return False
    db.delete(row)
    return True


def policies(db: Session) -> dict:
    """Every policy by id - HR's saved copy over the defaults. Phase 1A: every
    returned policy also carries `extraTypes` (bereavement on IN; the US
    policies ship with none - Neil, 11/02/2026). A saved policy with its
    own `extraTypes` wins; a saved policy with none inherits the defaults."""
    out = copy.deepcopy(DEFAULT_POLICIES)
    for pid, extras in EXTRA_TYPE_DEFAULTS.items():
        if pid in out:
            out[pid]["extraTypes"] = copy.deepcopy(extras)
    raw = _setting(db, POLICIES_KEY)
    if raw:
        try:
            saved = json.loads(raw)
        except ValueError:
            saved = {}
        for pid, p in (saved or {}).items():
            if isinstance(p, dict):
                out[pid] = {**out.get(pid, {}), **p, "id": pid}
                if "extraTypes" not in p and pid in EXTRA_TYPE_DEFAULTS:
                    # HR saved a policy before Phase 1A - inherit the new types.
                    out[pid]["extraTypes"] = copy.deepcopy(EXTRA_TYPE_DEFAULTS[pid])
    for pid, pol in out.items():
        pol.setdefault("extraTypes", [])
    return out


def _num(v, lo=0.0, hi=10000.0) -> float:
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise ValueError("Numbers only.")
    if x != x or x < lo or x > hi:
        raise ValueError(f"Keep numbers between {lo:g} and {hi:g}.")
    return x


def clean_policy(pid: str, p: dict) -> dict:
    """A policy HR saved, checked field by field (unknown keys dropped)."""
    if not isinstance(p, dict):
        raise ValueError("A policy is an object.")
    name = str(p.get("name") or "").strip()[:80]
    if not name:
        raise ValueError("Give the policy a name.")
    unit = p.get("unit") if p.get("unit") in ("hours", "days") else "hours"
    types = [t for t in (p.get("eligibleTypes") or []) if t in _EMP_TYPES]
    sick_in = p.get("sick") or {}
    vac_in = p.get("vacation") or {}
    sick = {"method": "none"}
    if sick_in.get("method") == "lump":
        sick = {"method": "lump", "hours": _num(sick_in.get("hours", 0), 0, 2000),
                "afterDays": int(_num(sick_in.get("afterDays", 0), 0, 3650))}
    vac = {"method": "none"}
    if vac_in.get("method") in ("per_hour", "anniversary"):
        tiers = []
        for t in vac_in.get("tiers") or []:
            tiers.append({"fromYears": int(_num(t.get("fromYears", 0), 0, 60)),
                          "hoursPerYear": _num(t.get("hoursPerYear", 0), 0, 2000)})
        tiers.sort(key=lambda t: t["fromYears"])
        if not tiers:
            raise ValueError("Add at least one vacation tier.")
        vac = {"method": vac_in["method"], "tiers": tiers}
        if vac["method"] == "per_hour":
            vac["baseHoursPerYear"] = _num(vac_in.get("baseHoursPerYear", 2080), 1, 5000)
            vac["basis"] = vac_in.get("basis") if vac_in.get("basis") in BASES else "worked"
    extras = _clean_extra_types(p.get("extraTypes") or [])
    return {"id": pid, "name": name, "unit": unit,
            "hoursPerDay": _num(p.get("hoursPerDay", 8), 1, 24),
            "eligibleTypes": types, "sick": sick, "vacation": vac,
            "extraTypes": extras}


_EXTRA_ID = re.compile(r"^[a-z0-9][a-z0-9_]{0,39}$")


def _clean_extra_types(items: list) -> list:
    """Phase 1A: validate a policy's extra leave types. Each entry becomes a
    clean dict with every field present. Unknown keys are dropped; a bad entry
    raises ValueError. Returns [] when nothing is given."""
    out: list = []
    seen: set = set()
    for i, raw in enumerate(items or []):
        if not isinstance(raw, dict):
            raise ValueError("Each extra leave type is an object.")
        tid = str(raw.get("id") or "").strip().lower()[:40]
        if not _EXTRA_ID.match(tid or ""):
            raise ValueError("Each extra leave type needs an id (letters, numbers, underscores).")
        if tid in BUCKETS:
            raise ValueError(f"'{tid}' is already a built-in bucket.")
        if tid in seen:
            raise ValueError(f"Duplicate extra leave type id: {tid}.")
        seen.add(tid)
        method = raw.get("method") if raw.get("method") in EXTRA_TYPE_METHODS else "none"
        name = str(raw.get("name") or "").strip()[:80] or tid.replace("_", " ").title()
        emps = [t for t in (raw.get("eligibleTypes") or []) if t in _EMP_TYPES]
        reasons: list[str] = []
        for r in (raw.get("drawFromReasons") or []):
            s = str(r or "").strip().lower()[:60]
            if s and s not in reasons:
                reasons.append(s)
        try:
            annual = _num(raw.get("annualHours", 0), 0, 5000)
            cap = _num(raw.get("balanceCapHours", 0), 0, 5000)
            carry = _num(raw.get("carryoverMax", 0), -1, 5000)
            waiting = int(_num(raw.get("waitingDays", 0), 0, 3650))
        except ValueError as e:
            raise ValueError(f"Extra type {tid}: {e}")
        out.append({
            "id": tid, "name": name, "paid": bool(raw.get("paid", True)),
            "method": method, "waitingDays": waiting,
            "annualHours": annual, "balanceCapHours": cap,
            "carryoverMax": carry, "payoutOnTerm": bool(raw.get("payoutOnTerm", False)),
            "eligibleTypes": emps, "drawFromReasons": reasons,
        })
    return out


def save_policies(db: Session, incoming: dict, by: str) -> dict:
    """Replace HR's saved policies. The four built-in ids always exist."""
    cleaned = {}
    for pid, p in (incoming or {}).items():
        pid = str(pid).strip().lower()[:40]
        if not pid or not all(c.isalnum() or c in "-_" for c in pid):
            raise ValueError("Policy ids are letters, numbers and dashes.")
        cleaned[pid] = clean_policy(pid, p)
    _put_setting(db, POLICIES_KEY, json.dumps(cleaned), by)
    return policies(db)


# ── Who gets which policy ───────────────────────────────────────────────────

def employee(db: Session, email: str):
    return (db.query(models.NexusEmployee)
            .filter(models.NexusEmployee.work_email == (email or "").strip().lower()).first())


def default_policy_id(db: Session, email: str, emp=None) -> str:
    import ca_breaks
    if emp is None:
        emp = employee(db, email)
    if emp is None:
        return "none"
    country = ca_breaks.country_of(db, email, emp)
    if country == "IN":
        return "in"
    rate = db.query(models.PayrollRate).filter(models.PayrollRate.employee_email == (email or "").lower()).first()
    if country in ("US", "USA") or (country == "" and rate is not None
                                    and (getattr(rate, "currency", "") or "USD").upper() == "USD"):
        rule = (getattr(rate, "overtime_rule", None) or "ca") if rate is not None else "ca"
        return "us-ca" if rule == "ca" else "us-other"
    return "none"


def on_ca_rule(db: Session, email: str, emp=None, pol: dict | None = None) -> bool:
    """Whether a person is on the California rule - the detection the CA
    sick policy uses (default_policy_id: US and the 'ca' overtime rule), or
    the CA policy itself assigned to them. Either one is enough: the law it
    stands for (leave_year_end.NO_FORFEIT_VACATION) must never be missed."""
    if pol is not None and pol.get("id") == "us-ca":
        return True
    return default_policy_id(db, email, emp) == "us-ca"


def policy_for(db: Session, email: str, emp=None, pols: dict | None = None) -> dict:
    pols = pols or policies(db)
    if emp is None:
        emp = employee(db, email)
    pid = ((getattr(emp, "leave_policy", "") or "") if emp is not None else "").strip()
    if pid not in pols:
        pid = default_policy_id(db, email, emp)
    p = dict(pols.get(pid) or pols["none"])
    p["assigned"] = bool(emp is not None and (getattr(emp, "leave_policy", "") or "") in pols)
    return p


def _start(emp) -> date | None:
    try:
        return date.fromisoformat((getattr(emp, "start_date", "") or "")[:10])
    except ValueError:
        return None


def benefit_exempt(emp) -> bool:
    """US-based contractors are benefit exempt (Visesh, Teams 11/02/2026):
    they never accrue or hold paid-leave balances, whatever a policy's
    eligible types say - a policy edit can no longer opt them in by
    accident. "US based" is the person's own country tag; a contractor
    with no country is not exempted here (tag the country first). India
    contractors keep their own rules (india_contractor_pay)."""
    return (emp is not None
            and (getattr(emp, "employment_type", "") or "") == "contractor"
            and (getattr(emp, "country", "") or "").strip().upper() == "US")


def _eligible_type(emp, pol: dict) -> bool:
    if benefit_exempt(emp):
        return False
    return emp is not None and (getattr(emp, "employment_type", "") or "full_time") in (pol.get("eligibleTypes") or [])


def _years_on(start: date, d: date) -> int:
    """Whole years of service completed on day d."""
    y = d.year - start.year - ((d.month, d.day) < (start.month, start.day))
    return max(0, y)


def _anniversary(start: date, years: int) -> date:
    try:
        return start.replace(year=start.year + years)
    except ValueError:              # Feb 29 start
        return start.replace(year=start.year + years, day=28)


def _tier(tiers: list, years: int) -> float:
    rate = 0.0
    for t in tiers or []:
        if years >= int(t.get("fromYears", 0)):
            rate = float(t.get("hoursPerYear", 0))
    return rate


def qb_hourly(annual, base) -> Fraction:
    """Vacation earned per hour worked, in hours, as QuickBooks holds it: the
    nearest whole second (40 h a year 0:01:09, 80 h 0:02:18, 120 h 0:03:28)."""
    return Fraction(round(Fraction(str(annual or 0)) * 3600 / Fraction(str(base or 2080))), 3600)


def lined_up(rows: list) -> Fraction:
    """What makes the vacation balance before QB_RATE_FROM a whole minute, never
    more than 30 seconds. QuickBooks was given that balance in hours and
    minutes, so both start from the same one and stay on the same minute.
    `rows`: the person's vacation rows that count (_after_cut)."""
    before = sum((Fraction(str(r.hours or 0)) for r in rows if (r.effective_date or "") < QB_RATE_FROM), Fraction(0))
    return Fraction((before * 60 + Fraction(1, 2)).__floor__(), 60) - before


def tier_since(tiers: list, start: date, years: int) -> tuple[float, str]:
    """(hours a year, the day that rate began) for someone `years` in - the
    anniversary that put them on their tier ('' when it is the start date)."""
    hours, frm = 0.0, 0
    for t in tiers or []:
        if years >= int(t.get("fromYears", 0)):
            hours, frm = float(t.get("hoursPerYear", 0)), int(t.get("fromYears", 0))
    return hours, (_anniversary(start, frm).isoformat() if frm else "")


def bucket_of(name: str, pol: dict | None = None) -> str:
    """Which balance a leave type / punch category draws from. Vacation /
    PTO / annual leave -> vacation; sick, personal and medical -> sick (one
    balance - "sick can also mean personal"). '' = unpaid, no balance.

    Phase 1B: if a policy is given, each extra type's `drawFromReasons`
    checks first - a punch whose category matches one of them lands in that
    type's bucket. Keyword matching is the fallback for the built-in two."""
    n = (name or "").strip().lower()
    if not n:
        return ""
    if pol:
        for t in (pol.get("extraTypes") or []):
            tid = (t.get("id") or "").strip()
            reasons = [str(r or "").strip().lower() for r in (t.get("drawFromReasons") or [])]
            if tid and any(r and r in n for r in reasons):
                return tid
    if any(w in n for w in ("vacation", "pto", "paid time off", "annual")):
        return "vacation"
    if any(w in n for w in ("sick", "personal", "medical")):
        return "sick"
    return ""


def all_buckets(db: Session, pols: dict | None = None) -> set:
    """Every bucket name the ledger can carry: BUCKETS plus every extra type
    id from every saved policy. Phase 1B uses this to validate ledger writes."""
    pols = pols if pols is not None else policies(db)
    out = set(BUCKETS)
    for p in pols.values():
        for t in (p.get("extraTypes") or []):
            tid = (t.get("id") or "").strip()
            if tid:
                out.add(tid)
    return out


# ── The balance ─────────────────────────────────────────────────────────────

def _rows(db: Session, email: str, exclude_ref: str = "") -> list:
    q = (db.query(models.LeaveLedgerEntry)
         .filter(models.LeaveLedgerEntry.employee_email == (email or "").strip().lower()))
    if exclude_ref:
        # The year-end rows of the closing being worked out (leave_year_end.py)
        # are not part of the balance they close.
        q = q.filter(models.LeaveLedgerEntry.ref_id != exclude_ref)
    return (q.order_by(models.LeaveLedgerEntry.effective_date.asc(), models.LeaveLedgerEntry.created_at.asc())
            .all())


def _today(db: Session, email: str) -> date:
    from routers import timeclock
    return date.fromisoformat(timeclock._employee_today(db, email))


def request_hours(r, hours_per_day: float, db: Session | None = None) -> float:
    """Hours a time-off request covers: its window on a part day, else its
    weekdays (Mon-Fri) at the policy's hours a day. With `db`, the person's
    own company holidays are not counted (Neil, 11/07/2026: a vacation over
    Thanksgiving drew the holiday from the balance) - the same working days
    as timeoff_recommend.working_days."""
    st, et = (getattr(r, "start_time", "") or ""), (getattr(r, "end_time", "") or "")
    if st and et:
        try:
            a = datetime.strptime(st, "%H:%M")
            b = datetime.strptime(et, "%H:%M")
            return max(0.0, (b - a).total_seconds() / 3600)
        except ValueError:
            return 0.0
    try:
        d0 = date.fromisoformat(r.start_date[:10])
        d1 = date.fromisoformat((r.end_date or r.start_date)[:10])
    except (TypeError, ValueError):
        return 0.0
    if db is not None:
        import timeoff_recommend
        return len(timeoff_recommend.working_days(db, r)) * hours_per_day
    n, d = 0, d0
    while d <= d1 and n < 400:
        if d.weekday() < 5:
            n += 1
        d += timedelta(days=1)
    return n * hours_per_day


def _hours_by_year(r, hours_per_day: float, db: Session) -> dict:
    """{year: hours} of a request, so each day is charged to its own year."""
    from types import SimpleNamespace
    first, last = (r.start_date or "")[:10], (r.end_date or r.start_date or "")[:10]
    if not first[:4].isdigit() or not last[:4].isdigit():
        return {}
    return {y: request_hours(SimpleNamespace(
                employee_email=r.employee_email, start_time=r.start_time, end_time=r.end_time,
                start_date=max(first, f"{y}-01-01"), end_date=min(last, f"{y}-12-31")), hours_per_day, db)
            for y in range(int(first[:4]), int(last[:4]) + 1)}


def _unbooked_parts(r, finals: list) -> list:
    """What of a request no finalized period covers yet: the request itself, or
    the runs of days left of one that is still going. The days inside a
    finalized period are settled - the balance already lost their hours."""
    from types import SimpleNamespace
    d, end = date.fromisoformat(r.start_date[:10]), date.fromisoformat((r.end_date or r.start_date)[:10])
    hit = sorted((date.fromisoformat(a), date.fromisoformat(b)) for a, b, _id in finals
                 if a <= end.isoformat() and b >= d.isoformat())
    if not hit:
        return [r]
    runs = []
    for a, b in hit:
        if a > d:
            runs.append((d, a - timedelta(days=1)))
        d = max(d, b + timedelta(days=1))
    if d <= end:
        runs.append((d, end))
    if (getattr(r, "start_time", "") or "") and (getattr(r, "end_time", "") or ""):
        return [r] if runs else []      # a part-day window counts once, however many days it names
    return [SimpleNamespace(employee_email=r.employee_email, start_time="", end_time="",
                            start_date=a.isoformat(), end_date=b.isoformat()) for a, b in runs]


def _leave_punch_hours(rows) -> dict:
    """{(bucket, day): hours} of the Sick, Personal and Vacation punches among
    `rows` (kind, at, local_date, category). Personal draws on sick."""
    from routers import timeclock
    out: dict = {}
    key = start = brk = None

    def add(a, b):
        out[key] = out.get(key, 0.0) + (b - a).total_seconds() / 3600
    for kind, at, day, cat in sorted(rows, key=lambda r: (r[1] or "", r[0] != "out")):
        t = timeclock._parse_iso((at or "")[:19])
        if kind == "in":
            cls, brk = timeclock._leave_class(cat), None
            key, start = ("vacation" if cls == "vacation" else "sick", day), (t if cls else None)
        elif start and kind == "break_start":
            brk = brk or t
        elif start and kind == "break_end" and brk:
            add(t, brk)          # the break is not leave
            brk = None
        elif start and kind == "out":
            add(start, max(start, brk or t))
            start = brk = None
    return out


def _split_left(db: Session, r, split: dict, finals: list, rows: list, cut: str) -> dict:
    """The sick and vacation hours of a request's own split that a finalized
    period has not taken off the balance yet. A period's ledger row is all the
    leave in it: what was used on days outside this request is other time off,
    and never comes off this one (01/01/2027)."""
    from routers import timeclock
    import ca_vacation
    first, last = r.start_date, r.end_date or r.start_date
    left = {b: float(split.get(b) or 0) for b in ("sick", "vacation")}
    theirs = None
    for a, z, ref in finals:
        if a > last or z < first:
            continue
        used = {b: -sum(float(x.hours or 0) for x in rows if x.kind == "used" and x.bucket == b and x.ref_id == ref)
                for b in left}
        if not any(left[b] and used[b] > 0 for b in left):
            continue
        theirs = theirs or ca_vacation.governed(db, r.employee_email)      # those days are in no row here
        for (b, day), h in _leave_punch_hours([(p.kind, p.at, p.local_date, p.category) for p in
                                               timeclock._period_punches(db, r.employee_email, a, z)]).items():
            if not first <= day <= last and day > cut and not (b == "vacation" and theirs(day)):
                used[b] -= h
        for b in left:
            left[b] -= max(0.0, used[b])
    return {b: max(0.0, h) for b, h in left.items()}


def sick_fit(db: Session, b: dict, r) -> tuple[float, float]:
    """(hours the request can draw on, hours left after it - negative is what
    it is short). Sick time is one calendar year's (Neil, 12/29/2026): a 2027
    day is checked against 2027's hours and never against what 2026 has left."""
    sick, this_year = b["sick"], int(b["sick"]["expiresOn"][:4])
    have, lefts = 0.0, []
    for y, need in _hours_by_year(r, float(b["policy"].get("hoursPerDay") or 8), db).items():
        if not need:
            continue
        if y <= this_year:
            room = float(sick["available"]) - float(sick["upcoming"])
        else:
            room = float(sick["nextYearHours"]) - float((sick["later"].get(str(y)) or {}).get("upcoming") or 0)
        have += room
        lefts.append(room - need)
    short = sum(x for x in lefts if x < 0)
    return have, short or min(lefts, default=have)


PAY_LABELS = {"sick": "My Sick Hours", "sick_vacation": "My Sick Hours, Then Vacation",
              "vacation": "My Vacation Hours", "unpaid": "Unpaid"}


def split_of(r) -> dict | None:
    """The hours a request was filed to be paid with, None on an older one."""
    try:
        return json.loads(getattr(r, "pay_split", "") or "") or None
    except ValueError:
        return None


def split_words(split: dict | None) -> str:
    """'4h 00m sick, 12h 00m unpaid'."""
    out = []
    for k in ("sick", "vacation", "unpaid"):
        m = round(float((split or {}).get(k) or 0) * 60)
        if m:
            out.append(f"{m // 60}h {m % 60:02d}m {k}")
    return ", ".join(out)


def pay_options(db: Session, email: str, r) -> dict | None:
    """How personal or sick time may be paid (Neil, 12/29/2026): the EMPLOYEE
    picks sick, vacation or unpaid. Sick is suggested while there is some and
    unpaid once there is none - vacation is only ever used because the person
    asked for it and the request was approved, never by default. None = there
    is nothing to pick (vacation, protected leave, no balance, India pay)."""
    import india_contractor_pay
    b = balances(db, email)
    if not b.get("live") or b.get("benefitExempt"):
        return None
    if bucket_of(r.type, policy_for(db, email, employee(db, email))) != "sick":
        return None
    if india_contractor_pay.works_in_india(db, email):
        return None
    years = {y: h for y, h in _hours_by_year(r, float(b["policy"].get("hoursPerDay") or 8), db).items() if h}
    if not years:
        return None
    need, year, crosses = sum(years.values()), max(years), len(years) > 1
    sick, vac = b["sick"], b["vacation"]
    # Pending requests hold their hours too: two asks never share the same four.
    if year <= int(sick["expiresOn"][:4]):
        room = sick["available"] - sick["upcoming"] - sick["pending"]
    else:
        booked = sick["later"].get(str(year)) or {}
        room = sick["nextYearHours"] - booked.get("upcoming", 0) - booked.get("pending", 0)
    room, vac_left = max(0.0, room), max(0.0, vac["available"] - vac["upcoming"] - vac["pending"])
    s = 0.0 if crosses else min(need, room)
    splits = []
    if s:
        splits.append(("sick", s, 0.0))
        if s < need and vac_left:
            splits.append(("sick_vacation", s, min(vac_left, need - s)))
    if vac_left:
        splits.append(("vacation", 0.0, min(vac_left, need)))
    splits.append(("unpaid", 0.0, 0.0))
    return {"needed": round(need, 2), "year": year, "sickLeft": round(room, 2), "vacationLeft": round(vac_left, 2),
            # Sick time is one year's, so a request over New Year cannot use it.
            "crossesYear": crosses, "suggested": splits[0][0] if s else "unpaid",
            "options": [{"key": k, "label": PAY_LABELS[k],
                         "split": {"sick": round(a, 2), "vacation": round(v, 2), "unpaid": round(need - a - v, 2)}}
                        for k, a, v in splits]}


def set_pay(db: Session, email: str, r, choice: str = "") -> None:
    """Fix how a new request is paid. ValueError when the choice is not (or no
    longer) one the person has."""
    opts = pay_options(db, email, r)
    if opts is None:
        return
    pick = next((o for o in opts["options"] if o["key"] == (choice or opts["suggested"])), None)
    if pick is None:
        raise ValueError("Your balance does not cover that choice. Pick how these days are paid again.")
    r.pay_with, r.pay_split = pick["key"], json.dumps(pick["split"])


def _after_cut(r, cut: str) -> bool:
    """Does a ledger row count on top of the opening import? The opening is
    what QuickBooks had left at the END of the cutover day, so a pay period's
    earned / used rows dated on that day are already inside it (11/18/2026:
    Amy's 10/04 - 10/17 accrual was counted twice). Anything else dated on the
    day itself (an HR adjustment) still counts."""
    d = r.effective_date or ""
    return r.kind == "opening" or d > cut or (d == cut and r.kind not in ("accrual", "used"))


def balances(db: Session, email: str, today: date | None = None, pols: dict | None = None,
             emp=None, with_entries: bool = False, exclude_ref: str = "",
             rows: list | None = None, cut: str | None = None) -> dict:
    """{live, cutover, policy, vacation: {...}, sick: {...}} for one person.
    Each bucket: available (hours, may be negative), plus how it was made.
    `rows` / `cut` / `today` let a caller that walks MANY people (the HR
    admin table) prefetch in batches instead of three queries per person
    (11/03/2026: the Balances tab took its ledger, latest punch and settings
    read once per employee - seconds of round trips)."""
    email = (email or "").strip().lower()
    if emp is None:
        emp = employee(db, email)
    cut = cut if cut is not None else cutover_for(db, email, emp)
    pol = policy_for(db, email, emp, pols)
    out = {"live": bool(cut), "cutover": cut,
           "policy": {"id": pol["id"], "name": pol["name"], "unit": pol.get("unit", "hours"),
                      "hoursPerDay": pol.get("hoursPerDay", 8), "assigned": pol.get("assigned", False)},
           "startDate": (getattr(emp, "start_date", "") or "") if emp is not None else "",
           "employmentType": (getattr(emp, "employment_type", "") or "") if emp is not None else "",
           # US-based contractors (Visesh, Teams 11/02/2026): no paid-leave
           # benefits - the card hides and the HR table says why.
           "benefitExempt": benefit_exempt(emp)}
    if not cut:
        return out
    today = today or _today(db, email)
    cut_d = date.fromisoformat(cut)
    start = _start(emp)
    eligible = _eligible_type(emp, pol) and start is not None
    if rows is None:
        rows = _rows(db, email, exclude_ref)

    # Vacation: carries over (unless the company's year-end says otherwise -
    # leave_year_end.py writes that as ledger rows, so it is in `rows`). Opening + everything since the cutover + the
    # anniversary grants that fell on or after the cutover.
    vac_rows = [r for r in rows if r.bucket == "vacation" and _after_cut(r, cut)
                and (r.effective_date or "") <= today.isoformat()]
    vac_total = sum(float(r.hours or 0) for r in vac_rows)
    grants = []
    vp = pol.get("vacation") or {}
    if vp.get("method") == "per_hour" and today.isoformat() >= QB_RATE_FROM:
        vac_total += float(lined_up(vac_rows))
    rate_now = 0.0
    next_tier = None
    if eligible and vp.get("method") == "anniversary":
        n = 1
        while n < 80:
            a = _anniversary(start, n)
            if a > today:
                break
            if a >= cut_d:
                h = _tier(vp.get("tiers"), n)
                if h:
                    grants.append({"date": a.isoformat(), "hours": h, "note": f"{n}-year anniversary"})
            n += 1
        nxt = _anniversary(start, _years_on(start, today) + 1)
        h = _tier(vp.get("tiers"), _years_on(start, today) + 1)
        if h:
            next_tier = {"date": nxt.isoformat(), "hours": h}
    elif eligible and vp.get("method") == "per_hour":
        yrs = _years_on(start, today)
        rate_now = _tier(vp.get("tiers"), yrs) / float(vp.get("baseHoursPerYear") or 2080)
        if today.isoformat() >= QB_RATE_FROM:
            rate_now = float(qb_hourly(_tier(vp.get("tiers"), yrs), vp.get("baseHoursPerYear")))
        if not rate_now:
            first = min((int(t.get("fromYears", 0)) for t in vp.get("tiers") or [] if t.get("hoursPerYear")), default=None)
            if first is not None:
                next_tier = {"date": _anniversary(start, first).isoformat(), "hours": 0}
    vac_total += sum(g["hours"] for g in grants)

    # Sick: this calendar year only (use it or lose it; a company that
    # carries sick over gets a `carryover` row dated Jan 1 - leave_year_end.py).
    y0 = date(today.year, 1, 1).isoformat()
    sp = pol.get("sick") or {}
    sick_rows = [r for r in rows if r.bucket == "sick" and (r.effective_date or "")[:4] == str(today.year)
                 and _after_cut(r, cut)
                 and (r.effective_date or "") <= today.isoformat()]
    opening = [r for r in sick_rows if r.kind == "opening"]
    sick_total = sum(float(r.hours or 0) for r in sick_rows)
    sick_grant = None
    eligible_on = ""
    if eligible and sp.get("method") == "lump":
        el = start + timedelta(days=int(sp.get("afterDays") or 0))
        eligible_on = el.isoformat()
        if el <= today and float(sp.get("hours") or 0) > 0:
            # The import already IS this year's sick time for anyone eligible
            # by the cutover - their year's grant is not added on top.
            replaced = bool(opening) and el <= cut_d and today.year == cut_d.year
            if not replaced:
                sick_grant = {"date": max(el, date.fromisoformat(y0)).isoformat(),
                              "hours": float(sp["hours"])}
                sick_total += sick_grant["hours"]

    # What is booked but not yet on a finalized card: approved time off from
    # today on, and pending requests.
    upcoming = {"vacation": 0.0, "sick": 0.0}
    pending = {"vacation": 0.0, "sick": 0.0}
    later: dict = {}      # sick booked in a later year: {"2027": {upcoming, pending}}
    hpd = float(pol.get("hoursPerDay") or 8)
    asked = (db.query(models.TimeOffRequest)
             .filter(models.TimeOffRequest.employee_email == email,
                     models.TimeOffRequest.status.in_(["approved", "pending"]),
                     models.TimeOffRequest.end_date >= today.isoformat()).all())
    begun = [r.start_date for r in asked if r.start_date < today.isoformat()]
    finals = [tuple(x) for x in
              db.query(models.TimeApproval.period_start, models.TimeApproval.period_end, models.TimeApproval.id)
              .filter(models.TimeApproval.employee_email == email, models.TimeApproval.kind == "final",
                      models.TimeApproval.revoked == 0, models.TimeApproval.period_end >= min(begun)).all()] if begun else []
    for r in asked:
        # Phase 1D: policy-aware, so a request that draws from an extra type
        # (whose name may also keyword-match vacation / sick) is counted once,
        # by the extras loop below - never here too.
        # Bereavement / Reproductive Loss draws only the Vacation or Sick
        # hours the person chose (bereavement.draw_type); unpaid draws none.
        import bereavement
        split = split_of(r)
        if split:
            # Only the hours the person chose to be paid with are booked.
            split = _split_left(db, r, split, finals, rows, cut)
            dest = upcoming if r.status == "approved" else pending
            dest["vacation"] += float(split.get("vacation") or 0)
            y, h = int(r.start_date[:4]), float(split.get("sick") or 0)
            if y == today.year:
                dest["sick"] += h
            elif y > today.year and h:
                row = later.setdefault(str(y), {"upcoming": 0.0, "pending": 0.0})
                row["upcoming" if r.status == "approved" else "pending"] += h
            continue
        b = bucket_of(bereavement.draw_type(r), pol)
        if b not in upcoming:
            continue
        if b == "sick":
            # Use it or lose it: a day next year comes out of next year's
            # hours, never this year's (Neil, 12/29/2026).
            for y, h in [x for part in _unbooked_parts(r, finals) for x in _hours_by_year(part, hpd, db).items()]:
                if y == today.year:
                    (upcoming if r.status == "approved" else pending)[b] += h
                elif y > today.year and h:
                    row = later.setdefault(str(y), {"upcoming": 0.0, "pending": 0.0})
                    row["upcoming" if r.status == "approved" else "pending"] += h
            continue
        (upcoming if r.status == "approved" else pending)[b] += sum(
            request_hours(part, hpd, db) for part in _unbooked_parts(r, finals))

    # The rate and why (11/20/2026): "80 h a year since 10/20/2026 (3 years)"
    # - QuickBooks keeps a typed rate per person, Nexus moves on the policy's
    # anniversary, and HR needs to see which one a number came from.
    per_year, since = (tier_since(vp.get("tiers"), start, _years_on(start, today))
                       if eligible and vp.get("method") == "per_hour" else (0.0, ""))
    out["vacation"] = {
        "method": vp.get("method", "none"), "available": round(vac_total, 4),   # 2 decimals is 36 seconds: enough to show a minute off
        "upcoming": round(upcoming["vacation"], 2), "pending": round(pending["vacation"], 2),
        "accrualPerHour": round(rate_now, 5), "grants": grants, "next": next_tier,
        "hoursPerYear": per_year, "tierSince": since,
        "basis": vp.get("basis", "worked") if vp.get("method") == "per_hour" else "",
        "eligible": eligible and vp.get("method", "none") != "none",
        "carriesOver": True,
    }
    out["sick"] = {
        "method": sp.get("method", "none"), "available": round(sick_total, 2),
        "upcoming": round(upcoming["sick"], 2), "pending": round(pending["sick"], 2),
        "later": later,
        # shortcut: next year's yearly grant only; add the carryover if a
        # company ever turns Carry on for sick time.
        "nextYearHours": (float(sp.get("hours") or 0)
                          if eligible_on and eligible_on <= f"{today.year + 1}-12-31" else 0.0),
        "grant": sick_grant, "eligibleOn": eligible_on,
        "eligible": bool(eligible and sp.get("method") == "lump" and eligible_on and eligible_on <= today.isoformat()
                         and (float(sp.get("hours") or 0) > 0 or sick_total > 0)),
        "expiresOn": f"{today.year}-12-31",
    }
    # Phase 1B: extra leave types (bereavement, floating_holiday, jury_duty,
    # ...) from the policy. Each type's balance is its ledger-row sum within
    # the cutover window; a lump method's annual grant is added once the
    # waiting period is past, mirroring sick's shape (replaced by an opening
    # import). upcoming / pending come from the policy's drawFromReasons.
    extras_out = []
    for t in (pol.get("extraTypes") or []):
        tid = (t.get("id") or "").strip()
        if not tid:
            continue
        type_rows = [r for r in rows if r.bucket == tid and _after_cut(r, cut)
                     and (r.effective_date or "") <= today.isoformat()]
        total = sum(float(r.hours or 0) for r in type_rows)
        type_eligible = emp is not None and not benefit_exempt(emp) and (
            not (t.get("eligibleTypes") or [])
            or (getattr(emp, "employment_type", "") or "full_time") in (t.get("eligibleTypes") or [])
        )
        eligible_on = ""
        grant = None
        if type_eligible and start is not None and t.get("method") == "lump" and float(t.get("annualHours") or 0) > 0:
            el = start + timedelta(days=int(t.get("waitingDays") or 0))
            eligible_on = el.isoformat()
            opening_rows = [r for r in type_rows if r.kind == "opening"]
            replaced = bool(opening_rows) and el <= cut_d and today.year == cut_d.year
            if el <= today and not replaced:
                grant = {"date": max(el, date.fromisoformat(y0)).isoformat(),
                         "hours": float(t["annualHours"])}
                total += grant["hours"]
        up = 0.0
        pd = 0.0
        reasons = [str(r or "").strip().lower() for r in (t.get("drawFromReasons") or [])]
        if reasons:
            for r in asked:
                import bereavement
                if split_of(r):
                    continue   # its hours are booked above, by the split
                rt = (bereavement.draw_type(r) or "").strip().lower()
                if any(x and x in rt for x in reasons):
                    hrs = sum(request_hours(part, hpd, db) for part in _unbooked_parts(r, finals))
                    if r.status == "approved":
                        up += hrs
                    else:
                        pd += hrs
        extras_out.append({
            "id": tid, "name": t.get("name") or tid, "paid": bool(t.get("paid", True)),
            "method": t.get("method", "none"), "available": round(total, 2),
            "upcoming": round(up, 2), "pending": round(pd, 2),
            "grant": grant, "eligibleOn": eligible_on,
            "eligible": bool(type_eligible and t.get("method") != "none"
                             and (not eligible_on or eligible_on <= today.isoformat())),
            "carriesOver": bool(t.get("carryoverMax") or 0),
            "payoutOnTerm": bool(t.get("payoutOnTerm", False)),
            # Phase 1D: the request form mirrors bucket_of() client-side.
            "drawFromReasons": reasons,
        })
    out["extraTypes"] = extras_out
    if with_entries:
        out["entries"] = [entry_dict(r) for r in reversed(rows)][:200]
    return out


def entry_dict(r) -> dict:
    return {"id": r.id, "bucket": r.bucket, "hours": round(float(r.hours or 0), 2), "kind": r.kind,
            "date": r.effective_date, "note": r.note or "", "by": r.created_by or "",
            "at": r.created_at or "", "refId": r.ref_id or ""}


def available(db: Session, email: str, bucket: str, day: str = "") -> float | None:
    """Hours left in one bucket, or None when balances aren't set up yet.
    Phase 1B: extra types (bereavement, floating_holiday, ...) are read from
    the `extraTypes` list on the balance payload. Sick time for a `day` in
    another year is that year's, not this one's: a closed year as it stood
    before its own year end expired it, a later one as of that day."""
    today, y, ref = _today(db, email), day[:4], ""
    if bucket == "sick" and y.isdigit() and int(y) != today.year:
        if int(y) < today.year:
            import leave_year_end
            ref = leave_year_end.ref_for("sick", f"{y}-12-31")
        today = date(int(y), 12, 31) if ref else date.fromisoformat(day[:10])
    b = balances(db, email, today=today, exclude_ref=ref)
    if not b.get("live"):
        return None
    if bucket in b:
        return float(b[bucket]["available"])
    for t in (b.get("extraTypes") or []):
        if t.get("id") == bucket:
            return float(t["available"])
    return None


def open_sick_hours(db: Session, email: str, day: str, extra=()) -> float:
    """Sick and Personal hours on the Time Sheet in `day`'s year that no
    finalized period has taken off the balance yet. `extra`: punches asked
    for but not on the card (kind, at, local_date, category)."""
    from routers import timeclock
    cut, y = cutover_for(db, email), day[:4]
    finals = (db.query(models.TimeApproval.period_start, models.TimeApproval.period_end)
              .filter(models.TimeApproval.employee_email == email, models.TimeApproval.kind == "final",
                      models.TimeApproval.revoked == 0, models.TimeApproval.period_end >= f"{y}-01-01").all())
    rows = [(p.kind, p.at, p.local_date, p.category)
            for p in [*timeclock._live_punches(db, email, f"{y}-01-01", f"{int(y) + 1}-01-01"), *extra]]
    return round(sum(h for (b, ld), h in _leave_punch_hours(rows).items()
                     if b == "sick" and ld[:4] == y and ld > (cut or "") and not any(a <= ld <= z for a, z in finals)), 2)


# ── Writing ─────────────────────────────────────────────────────────────────

def add_entry(db: Session, email: str, bucket: str, hours: float, kind: str, day: str,
              note: str = "", by: str = "", ref_id: str = "", sealed: bool = False) -> models.LeaveLedgerEntry:
    """Phase 1B: `bucket` can be `vacation`, `sick`, or any extra type id a
    saved policy defines (bereavement, floating_holiday, jury_duty, ...).
    Anything else is refused."""
    if bucket not in all_buckets(db):
        raise ValueError(f"bucket must be a configured leave type, got {bucket!r}")
    # A California vacation entry under the 2027 policy (ca_vacation.py) is
    # permanent and keeps 8 decimals: 39 periods rounded to 4 miss the cap.
    if bucket == "vacation" and kind in ("adjust", "opening", "payout") and not sealed:
        import ca_vacation
        sealed = ca_vacation.governed(db, email)(day)
    row = models.LeaveLedgerEntry(id=str(uuid.uuid4()), employee_email=(email or "").strip().lower(),
                                  bucket=bucket, hours=round(float(hours), 8 if sealed else 4), kind=kind,
                                  sealed=1 if sealed else 0,
                                  effective_date=day, ref_id=ref_id, note=(note or "")[:300],
                                  created_by=by, created_at=_now())
    db.add(row)
    return row


def set_opening(db: Session, email: str, vacation: float | None, sick: float | None, by: str,
                extras: dict | None = None) -> list:
    """The one-time import: each given bucket's opening row is replaced.

    Phase 1B: `extras={type_id: hours}` sets opening rows for extra leave
    types too (bereavement / floating_holiday / jury_duty / ...). Each id
    must be a configured bucket."""
    cut = cutover_for(db, email)
    if not cut:
        raise ValueError("Set the start date first.")
    out = []
    pairs = [("vacation", vacation), ("sick", sick)]
    for tid, hours in (extras or {}).items():
        pairs.append((tid, hours))
    for bucket, hours in pairs:
        if hours is None:
            continue
        rows = (db.query(models.LeaveLedgerEntry)
                .filter(models.LeaveLedgerEntry.employee_email == email, models.LeaveLedgerEntry.bucket == bucket,
                        models.LeaveLedgerEntry.kind == "opening"))
        # A permanent opening is corrected by a second row, never replaced.
        fixed = sum(float(r.hours or 0) for r in rows if r.sealed)
        rows.filter(models.LeaveLedgerEntry.sealed == 0).delete(synchronize_session=False)
        out.append(add_entry(db, email, bucket, hours - fixed, "opening", cut,
                             "Opening balance corrected (import)" if fixed else "Opening balance (import)", by))
    return out


def period_entries(db: Session, email: str, start: str, end: str) -> list[dict]:
    """What a finalized period adds: vacation earned from its worked hours,
    and the sick / vacation hours it paid. Pure read - [] before the cutover."""
    import timesheet_review
    from routers import timeclock
    email = (email or "").strip().lower()
    emp = employee(db, email)
    cut = cutover_for(db, email, emp)
    if not cut or end <= cut:
        return []
    pol = policy_for(db, email, emp)
    start_d = _start(emp)
    pay_type = timeclock._pay_type(db, email)
    card = timesheet_review.card_for(db, email, start, end, pay_type)
    vp = pol.get("vacation") or {}
    per_hour = (vp.get("method") == "per_hour" and _eligible_type(emp, pol) and start_d is not None)
    base = float(vp.get("baseHoursPerYear") or 2080)
    paid_basis = vp.get("basis") == "paid"
    earned = 0.0
    no_ot = False       # some overtime was left out (said in the note)
    on_hours = 0.0      # the hours the accrual was earned on (shown in its note)
    used = {}           # (bucket, year) -> [hours, last day]
    # Days the 2027 California policy decides are ca_vacation.py's: no
    # vacation is earned or used on them here. Sick time still is.
    import ca_vacation
    theirs = ca_vacation.governed(db, email, emp)
    earned_to = end
    if theirs(end):
        earned_to = max((x for x in (d.get("date") or "" for d in card.get("days") or []) if start <= x and not theirs(x)),
                        default=start)
    for d in card.get("days") or []:
        ds = d.get("date") or ""
        if not ds or ds <= cut or ds < start or ds > end:
            continue     # the cutover day itself is inside the opening import
        leave = {"sick": (d.get("sickMin") or 0) + (d.get("personalMin") or 0),
                 "vacation": d.get("vacationMin") or 0}
        ca = theirs(ds)
        if ca:
            leave["vacation"] = 0
        ot = (d.get("otMin") or 0) + (d.get("dtMin") or 0)
        worked = (d.get("regMin") or 0) + ot
        if not worked and d.get("workedMin"):
            worked = max(0, (d.get("workedMin") or 0) - leave["sick"] - leave["vacation"])
        basis_min = worked + (leave["sick"] + leave["vacation"] if paid_basis else 0)
        if ds >= NO_OVERTIME_FROM:
            # Regular hours worked and nothing else, whatever the policy's
            # basis says: sick, vacation, personal and overtime hours earn no
            # vacation (Charmi 12/01, the call of 12/02/2026).
            basis_min = worked - ot
            no_ot = no_ot or ot > 0
        if per_hour and basis_min and not ca:
            annual = _tier(vp.get("tiers"), _years_on(start_d, date.fromisoformat(ds)))
            rate = float(qb_hourly(annual, base)) if ds >= QB_RATE_FROM else annual / base
            earned += basis_min / 60 * rate
            if rate:
                on_hours += basis_min / 60
        if card.get("indiaPolicy"):
            continue     # paid leave is what the India Contractor policy covered (below)
        for b, m in leave.items():
            if m:
                k = (b, ds[:4])
                cur = used.get(k, [0.0, ds])
                used[k] = [cur[0] + m / 60, max(cur[1], ds)]
    if card.get("indiaPolicy"):
        # India Contractor policy (Oct 27 2026): a Sick / Vacation day uses
        # the half days of balance it was credited from - Personal and any
        # leave the balance could not cover use nothing.
        for fd in card.get("fixedDays") or []:
            ds = fd.get("date") or ""
            m = int(fd.get("leaveUsedMin") or 0)
            b = fd.get("leaveBucket") or ""
            if not m or b not in BUCKETS or not ds or ds <= cut or ds < start or ds > end:
                continue
            k = (b, ds[:4])
            cur = used.get(k, [0.0, ds])
            used[k] = [cur[0] + m / 60, max(cur[1], ds)]
    out = []
    span = f"{start} - {end}"
    if earned > 0:
        out.append({"bucket": "vacation", "hours": round(earned, 4), "kind": "accrual", "date": earned_to,
                    "note": f"Earned in pay period {span} on {on_hours:z.2f} h "
                            f"{'paid' if paid_basis else 'worked'}"
                            f"{', overtime not counted' if no_ot else ''}"})
    for (b, _y), (h, last) in sorted(used.items()):
        out.append({"bucket": b, "hours": -round(h, 4), "kind": "used", "date": last,
                    "note": f"Paid {b} in pay period {span}"})
    return out


def open_periods(db: Session, email: str, cut: str, today: date, *, finals: set | None = None,
                 punch_days: dict | None = None, preview: bool = False) -> list[dict]:
    """Closed pay periods since the cutover that have time in them but are
    NOT finalized - their earned and used hours are not in the balance yet
    (11/20/2026: a vacation day looked "missing" from a balance because
    its pay period was never finalized). The balance says so instead of
    quietly reading low or high.

    `finals` {(email, period_start)} and `punch_days` {email: {day: has_leave}}
    let the HR table prefetch; `preview` adds what finalizing would write
    (period_entries - the timecard is computed, so only when asked)."""
    import timesheet_review
    email = (email or "").strip().lower()
    if not cut:
        return []
    if punch_days is None:
        punch_days = _punch_days(db, [email], cut)
    days = punch_days.get(email) or {}
    if not days:
        return []
    if finals is None:
        finals = _finals(db, [email], cut)
    # The periods come from the punch days themselves - one pay-type read,
    # then pure date math for hourly staff (the HR table walks everyone).
    from routers import timeclock
    pay_type = timeclock._pay_type(db, email)
    spans: dict = {}                     # start -> [end, has leave]
    for d in sorted(days):
        if d <= cut:
            continue
        hit = next((v for st, v in spans.items() if st <= d <= v[0]), None)
        if hit is not None:
            hit[1] = hit[1] or bool(days[d])
            continue
        if pay_type == "fixed":
            s, e, _pt = timesheet_review.period_for(db, email, d)
        else:
            s, e = timeclock._pay_period(d)
        spans[s] = [e, bool(days[d])]
    out = []
    for s, (e, has_leave) in sorted(spans.items()):
        if e >= today.isoformat() or e <= cut or (email, s) in finals:
            continue                      # still open, inside the opening, or finalized
        row = {"start": s, "end": e, "payType": pay_type, "hasLeave": has_leave}
        if preview:
            try:
                row["entries"] = period_entries(db, email, s, e)
            except Exception:  # noqa: BLE001 - the notice shows without the figures
                row["entries"] = []
        out.append(row)
    return out


def _finals(db: Session, emails: list, cut: str) -> set:
    return {((r.employee_email or "").lower(), r.period_start) for r in
            db.query(models.TimeApproval.employee_email, models.TimeApproval.period_start)
            .filter(models.TimeApproval.employee_email.in_(emails), models.TimeApproval.kind == "final",
                    models.TimeApproval.revoked == 0, models.TimeApproval.period_end > cut).all()}


def _punch_days(db: Session, emails: list, cut: str) -> dict:
    """{email: {local day: True when a Sick / Vacation / Personal punch}}."""
    out: dict = {}
    for em, d, cat in (db.query(models.TimePunch.employee_email, models.TimePunch.local_date,
                                models.TimePunch.category)
                       .filter(models.TimePunch.employee_email.in_(emails), models.TimePunch.voided == 0,
                               models.TimePunch.local_date > cut).all()):
        if not d:
            continue
        m = out.setdefault((em or "").lower(), {})
        m[d] = m.get(d, False) or bool(bucket_of(cat or ""))
    return out


def record_period(db: Session, email: str, start: str, end: str, ref_id: str, by: str = "") -> int:
    """Write a finalized period's leave rows (replacing any for the same
    finalize row). Everything is computed before anything is written."""
    entries = period_entries(db, email, start, end)
    (db.query(models.LeaveLedgerEntry).filter(models.LeaveLedgerEntry.ref_id == ref_id)
     .delete(synchronize_session=False))
    for e in entries:
        add_entry(db, email, e["bucket"], e["hours"], e["kind"], e["date"], e["note"], by or "system", ref_id)
    return len(entries)


def remove_period(db: Session, ref_id: str) -> int:
    if not ref_id:
        return 0
    return (db.query(models.LeaveLedgerEntry).filter(models.LeaveLedgerEntry.ref_id == ref_id)
            .delete(synchronize_session=False))
