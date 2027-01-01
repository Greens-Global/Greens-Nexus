"""Paid leave balances - the API (Neil / Charmi call, Oct 19 2026). The
rules live in backend/leave_balances.py.

Employees read their own balance. HR (timesheet_review.is_hr: the company's
HR contact, an administrator, a Full HR grant) reads and corrects anyone's
in their reach, imports the opening balances and picks a person's policy.
The start date, the policies and Recalculate are company-wide, so they need
an administrator or a Full HR grant. A manager reads their direct reports'.
"""
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

import ca_vacation
import leave_balances as lb
import leave_year_end as lye
import models
import payroll_staff
import scoped_settings
import timesheet_review
from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, get_current_user, level_for
from database import get_db

router = APIRouter(prefix="/leave-balances", tags=["Leave Balances"],
                   dependencies=[Depends(get_current_user)])


def _me(user: dict) -> str:
    return (user.get("email") or "").strip().lower()


def _hr_global(db: Session, me: str) -> bool:
    return (level_for(me, db) >= _LEVELS["administrator"]
            or _module_level(me, "hr", db) >= _MODULE_LEVEL_RANK["full"])


def _require_global(db: Session, me: str) -> None:
    if not _hr_global(db, me):
        raise HTTPException(403, "Only an administrator or HR with Full access can change this.")


def _can_manage(db: Session, me: str, email: str) -> bool:
    return timesheet_review.is_hr(db, me, email)


def _require_manage(db: Session, me: str, email: str) -> None:
    if not _can_manage(db, me, email):
        raise HTTPException(403, "You can't change this person's leave balance.")


def _with_year_end(db: Session, email: str, out: dict, emp=None) -> dict:
    """What happens to each bucket at the next year end (leave_year_end.py)."""
    if out.get("live"):
        if ca_vacation.configs(db):
            import ca_vacation_flow
            out["ca"] = ca_vacation_flow.card(db, emp or lb.employee(db, email), float((out.get("vacation") or {}).get("available") or 0))
        try:
            out["yearEnd"] = lye.rules_for(db, email, emp)
        except Exception:  # noqa: BLE001 - the balance shows without it
            pass
    return out


@router.get("/me")
def my_balance(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _with_year_end(db, _me(user), lb.balances(db, _me(user), with_entries=True))


@router.get("/person/{email}")
def person_balance(email: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me, email = _me(user), (email or "").strip().lower()
    emp = lb.employee(db, email)
    if emp is None:
        raise HTTPException(404, "Person not found")
    is_mgr = (emp.manager_email or "").strip().lower() == me
    if not (me == email or is_mgr or _can_manage(db, me, email)):
        raise HTTPException(403, "You can't see this person's leave balance.")
    out = _with_year_end(db, email, lb.balances(db, email, emp=emp, with_entries=True), emp)
    out["canEdit"] = _can_manage(db, me, email)
    out["caPolicy"] = bool(ca_vacation.configs(db)) and ca_vacation.is_ca(db, emp)
    out["name"] = f"{emp.first_name or ''} {emp.last_name or ''}".strip()
    if out["canEdit"] and out.get("live"):
        # Closed periods not finalized, with what finalizing would add (11/20/2026).
        try:
            out["openPeriods"] = lb.open_periods(db, email, out.get("cutover") or "", lb._today(db, email),
                                                 preview=True)
        except Exception:  # noqa: BLE001 - the balance shows without it
            out["openPeriods"] = []
    return out


def _reach(db: Session, user: dict) -> tuple[bool, set, list]:
    """(every company?, the companies, the people) an HR person's leave
    screens cover - the Balances table and Compare With QuickBooks read the
    same list."""
    glob = _year_end_all(db, user)
    companies = set() if glob else _year_end_companies(db, user)
    if not glob and not companies:
        raise HTTPException(403, "Leave balances are for HR.")
    q = (db.query(models.NexusEmployee)
         .filter(models.NexusEmployee.work_email != "",
                 models.NexusEmployee.status.in_(["active", "onboarding"]),
                 # Guests on payroll are staff (Charmi, 11/20/2026 - payroll_staff.py).
                 payroll_staff.staff_clause()))
    if not glob:
        q = q.filter(models.NexusEmployee.company.in_(list(companies)))
    return glob, companies, q.order_by(models.NexusEmployee.first_name.asc(),
                                       models.NexusEmployee.last_name.asc()).all()


class CompareIn(BaseModel):
    file: str                      # the QuickBooks Time Off report, base64
    name: str = ""


@router.post("/compare-quickbooks")
def compare_quickbooks(body: CompareIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Compare With QuickBooks (11/20/2026, leave_qb_compare.py): the Time Off
    report against every balance in the caller's reach, each difference with
    its cause. A pure read - the file is not kept."""
    import base64
    import binascii

    import leave_qb_compare
    me = _me(user)
    glob, _companies, emps = _reach(db, user)
    if not glob:
        emps = [e for e in emps if (e.work_email or "").strip().lower() != me]
    raw = (body.file or "").split(",", 1)[-1]
    try:
        data = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(400, "That file could not be read. Choose the report again.")
    try:
        return leave_qb_compare.compare(db, data, emps)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.get("/admin")
def admin_overview(as_of: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Everyone this HR person looks after, with their balances. `as_of`
    (YYYY-MM-DD, Charmi 11/17/2026) reads every balance as it stood at the end
    of that day - e.g. the last pay date, to match a QuickBooks pay stub
    while the newest finalized period is not paid yet. Only the
    companies inside their reach (11/02/2026): every company for HR whose
    reach no wall or scope limits (_year_end_all), else the companies they
    are HR for (hr_access.is_hr_for_company - an Administrator is walled to
    their own)."""
    me = _me(user)
    glob, companies, emps = _reach(db, user)
    pols = lb.policies(db)
    emails = [(e.work_email or "").strip().lower() for e in emps]
    # Three batched reads instead of three queries per person (11/03/2026:
    # this table took seconds - one ledger, one latest-punch and one settings
    # round trip per employee).
    led_by: dict = {}
    for r in (db.query(models.LeaveLedgerEntry)
              .filter(models.LeaveLedgerEntry.employee_email.in_(emails))
              .order_by(models.LeaveLedgerEntry.effective_date.asc(), models.LeaveLedgerEntry.created_at.asc()).all()):
        led_by.setdefault((r.employee_email or "").lower(), []).append(r)
    newest = (db.query(models.TimePunch.employee_email, func.max(models.TimePunch.at).label("mx"))
              .filter(models.TimePunch.employee_email.in_(emails))
              .group_by(models.TimePunch.employee_email).subquery())
    offs = {(em or "").lower(): (o or 0) for em, o in
            (db.query(models.TimePunch.employee_email, models.TimePunch.tz_offset_min)
             .join(newest, (models.TimePunch.employee_email == newest.c.employee_email)
                   & (models.TimePunch.at == newest.c.mx)).all())}
    base_cut = lb.cutover(db)
    own_cuts = lb.company_cutovers(db)
    now_utc = datetime.now(timezone.utc)
    # Closed pay periods not finalized yet (11/20/2026) - two batched reads.
    low_cut = min([c for c in [base_cut, *own_cuts.values()] if c] or [""])
    finals = lb._finals(db, emails, low_cut) if low_cut else set()
    punch_days = lb._punch_days(db, emails, low_cut) if low_cut else {}
    as_of_d = None
    if as_of:
        try:
            as_of_d = date.fromisoformat(as_of.strip()[:10])
        except ValueError:
            raise HTTPException(400, "Pick the date as MM/DD/YYYY.")
    people = []
    for emp in emps:
        email = (emp.work_email or "").strip().lower()
        if email == me and not glob:
            continue
        local_today = (now_utc - timedelta(minutes=offs.get(email, 0))).date()
        if as_of_d is not None:
            local_today = min(as_of_d, local_today)
        b = lb.balances(db, email, today=local_today, pols=pols, emp=emp,
                        rows=led_by.get(email, []), cut=own_cuts.get(emp.company or "") or base_cut
                        or lb.opening_day(led_by.get(email, [])))
        open_p = []
        if b.get("live") and as_of_d is None:
            try:
                open_p = lb.open_periods(db, email, b.get("cutover") or "", local_today,
                                         finals=finals, punch_days=punch_days)
            except Exception:  # noqa: BLE001 - one person's periods never stop the table
                open_p = []
        people.append({"email": email, "name": f"{emp.first_name or ''} {emp.last_name or ''}".strip() or email,
                       "company": emp.company or "", "department": emp.department or "",
                       "openPeriods": open_p, **b})
    return {"cutover": lb.cutover(db), "asOf": as_of_d.isoformat() if as_of_d else "",
            "companies": _company_cutovers(db, None if glob else companies),
            "canSetup": glob,
            # The policies are every company's (Neil, 11/02/2026): a Super Administrator's.
            "canEditPolicies": _super(db, user),
            "policies": list(pols.values()), "defaults": list(lb.DEFAULT_POLICIES.keys()), "people": people}


def _super(db: Session, user: dict) -> bool:
    import settings_walls
    return settings_walls.is_super_admin(db, user)


def _company_cutovers(db: Session, only=None) -> list:
    """Each company with the start date that applies to it and whether it is
    its own (Oct 23: a company may have one of its own). `only` limits the
    list to those company ids (None = every company)."""
    own = lb.company_cutovers(db)
    return [{"id": e.id, "name": e.name or "", "cutover": own.get(e.id) or lb.cutover(db), "own": e.id in own}
            for e in db.query(models.HrEntity).order_by(models.HrEntity.name).all()
            if only is None or e.id in only]


class CutoverIn(BaseModel):
    date: str = ""
    company: str = ""      # '' = the organization's; else that company's own
    reset: bool = False    # a company: drop its own and follow the organization's


@router.put("/cutover")
def set_cutover(body: CutoverIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    _require_global(db, me)
    cid = (body.company or "").strip()
    if cid and not db.query(models.HrEntity.id).filter(models.HrEntity.id == cid).first():
        raise HTTPException(404, "Company not found.")
    # The organization's date needs company-wide access; a walled
    # administrator sets their own companies' (11/02/2026).
    from routers.timeclock import _require_company_manage
    _require_company_manage(user, db, cid, "The leave balance start date")
    if body.reset and cid:
        lb.clear_cutover(db, cid)
    else:
        try:
            lb.set_cutover(db, (body.date or "").strip()[:10], me, cid)
        except ValueError:
            raise HTTPException(400, "Pick a valid start date.")
    db.commit()
    glob = _year_end_all(db, user)
    return {"cutover": lb.cutover(db), "companies": _company_cutovers(db, None if glob else _year_end_companies(db, user))}


class PoliciesIn(BaseModel):
    policies: dict


@router.put("/policies")
def save_policies(body: PoliciesIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    _require_global(db, me)
    # The leave policies are every company's (Neil, 11/02/2026): Super
    # Administrators only.
    import settings_walls
    settings_walls.require_super_admin_for_org(db, user, "Changing the leave policies")
    try:
        pols = lb.save_policies(db, body.policies, me)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.commit()
    return {"policies": list(pols.values())}


class ImportRow(BaseModel):
    email: str
    vacation: Optional[float] = None
    sick: Optional[float] = None


class ImportIn(BaseModel):
    rows: List[ImportRow]
    unit: str = "hours"          # hours | days (days x the person's policy hours a day)


@router.post("/import")
def import_opening(body: ImportIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The one-time import of what each person had left in QuickBooks on the
    start date. Re-importing a person replaces their opening numbers."""
    me = _me(user)
    if not lb.any_cutover(db):
        raise HTTPException(400, "Set the start date before importing balances.")
    if len(body.rows) > 2000:
        raise HTTPException(400, "Import at most 2,000 people at a time.")
    pols = lb.policies(db)
    done, errors = 0, []
    for i, r in enumerate(body.rows, start=1):
        email = (r.email or "").strip().lower()
        emp = lb.employee(db, email) if email else None
        if emp is None:
            errors.append({"row": i, "email": email, "error": "Not a person in Nexus"})
            continue
        if not _can_manage(db, me, email):
            errors.append({"row": i, "email": email, "error": "Not someone you look after"})
            continue
        vals = []
        for v in (r.vacation, r.sick):
            if v is None:
                vals.append(None)
                continue
            if v < 0 or v > 5000:
                vals.append("bad")
                continue
            hpd = float(lb.policy_for(db, email, emp, pols).get("hoursPerDay") or 8)
            vals.append(round(v * hpd, 4) if body.unit == "days" else float(v))
        if "bad" in vals:
            errors.append({"row": i, "email": email, "error": "Balances must be between 0 and 5,000"})
            continue
        if vals == [None, None]:
            errors.append({"row": i, "email": email, "error": "No vacation or sick number"})
            continue
        lb.set_opening(db, email, vals[0], vals[1], me)
        done += 1
    db.commit()
    return {"imported": done, "errors": errors}


class AdjustIn(BaseModel):
    email: str
    bucket: str
    hours: float
    note: str


@router.post("/adjust")
def adjust(body: AdjustIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me, email = _me(user), (body.email or "").strip().lower()
    _require_manage(db, me, email)
    if not lb.cutover_for(db, email):
        raise HTTPException(400, "Set the start date first.")
    # Phase 1D: an extra type a saved policy defines (bereavement,
    # floating_holiday, ...) can be adjusted like vacation and sick.
    if body.bucket not in lb.all_buckets(db):
        raise HTTPException(400, "bucket must be vacation, sick, or a configured leave type")
    if not body.hours or abs(body.hours) > 5000:
        raise HTTPException(400, "Enter the hours to add (or a negative number to take away).")
    note = (body.note or "").strip()
    if not note:
        raise HTTPException(400, "Add a note saying why.")
    from routers import timeclock
    row = lb.add_entry(db, email, body.bucket, body.hours, "adjust", timeclock._employee_today(db, email), note, me)
    db.flush()
    ca_vacation.sync(db, email, me)      # nothing unless the California 2027 policy covers them
    db.commit()
    return lb.entry_dict(row)


class AssignIn(BaseModel):
    email: str
    policy_id: str = ""          # '' = the default for their country


@router.put("/assign")
def assign_policy(body: AssignIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me, email = _me(user), (body.email or "").strip().lower()
    _require_manage(db, me, email)
    pid = (body.policy_id or "").strip()
    if pid and pid not in lb.policies(db):
        raise HTTPException(400, "Unknown policy")
    emp = lb.employee(db, email)
    if emp is None:
        raise HTTPException(404, "Person not found")
    emp.leave_policy = pid
    db.commit()
    return lb.balances(db, email, emp=emp)


@router.post("/recalculate")
def recalculate(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Rebuild the earned / used rows of every period finalized since the
    start date - after the start date or a policy changes. Only for the
    people inside the caller's reach (01/01/2027: a company-limited one
    rewrote every company's)."""
    me = _me(user)
    _require_global(db, me)
    # From the earliest start date anywhere; each person's own is applied
    # inside record_period (period_entries).
    cut = min([d for d in [lb.cutover(db), *lb.company_cutovers(db).values()] if d] or [""])
    if not cut:
        raise HTTPException(400, "Set the start date first.")
    rows = (db.query(models.TimeApproval)
            .filter(models.TimeApproval.kind == "final", models.TimeApproval.revoked == 0,
                    models.TimeApproval.period_end >= cut).all())
    from routers.timeclock import _visible_emails
    mine = _visible_emails(db, user)
    if mine is not None:
        rows = [r for r in rows if (r.employee_email or "").strip().lower() in mine]
    periods, failed = 0, []
    for r in rows:
        try:
            lb.record_period(db, r.employee_email, r.period_start, r.period_end, r.id, me)
            periods += 1
        except Exception as e:  # noqa: BLE001 - one bad card never stops the rest
            failed.append({"email": r.employee_email, "start": r.period_start, "error": str(e)[:200]})
    db.commit()
    return {"periods": periods, "failed": failed}


# ── California vacation, the 2027 policy (Neil, 12/29/2026 - ca_vacation.py) ─

@router.get("/ca-vacation")
def ca_vacation_setup(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The saved policies (none = not on), what the form starts from, and
    what is still missing for each person in the caller's reach."""
    _glob, _companies, emps = _reach(db, user)
    mine = {(e.work_email or "").lower() for e in emps}
    return {"policies": ca_vacation.configs(db), "template": ca_vacation.TEMPLATE, "canEdit": _super(db, user),
            "ahead": ca_vacation.ahead(db, date.today().isoformat()),
            "people": [p for p in ca_vacation.readiness(db) if p["email"] in mine]}


@router.put("/ca-vacation")
def save_ca_vacation(body: dict, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Turn the policy on, or a later version of it, from its effective date."""
    import settings_walls
    settings_walls.require_super_admin_for_org(db, user)
    try:
        rows = ca_vacation.save_config(db, body, _me(user), date.today().isoformat())
    except (ValueError, TypeError, AttributeError) as e:
        raise HTTPException(400, str(e) if isinstance(e, ValueError) else "Check the policy's numbers.")
    db.commit()
    return {"policies": rows}


@router.delete("/ca-vacation/{effective_date}")
def withdraw_ca_vacation(effective_date: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Take back a policy whose start date is still ahead (a wrong date used
    to take effect whatever was saved after it). One in force stays."""
    import settings_walls
    settings_walls.require_super_admin_for_org(db, user)
    try:
        rows = ca_vacation.withdraw_config(db, effective_date, _me(user), date.today().isoformat())
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.commit()
    return {"policies": rows}


class ExemptIn(BaseModel):
    email: str
    exempt: bool
    from_date: str = ""          # '' = since always
    note: str


class ScheduleIn(BaseModel):
    email: str
    forty_hours: bool
    from_date: str = ""          # '' = since always
    note: str


class AddedHoursIn(BaseModel):
    email: str
    date: str
    hours: float
    note: str


def _ca_person(db: Session, me: str, body, day: str):
    """The person HR is answering for, locked. HR only, always with a reason."""
    email = (body.email or "").strip().lower()
    _require_manage(db, me, email)
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).with_for_update().first()
    if emp is None:
        raise HTTPException(404, "Person not found")
    if day and not lb._valid_day(day):
        raise HTTPException(400, "Pick a valid date.")
    if not body.note.strip():
        raise HTTPException(400, "Add a note saying why.")
    return emp


def _ca_saved(db: Session, emp, me: str) -> dict:
    # The answer itself is on the permanent record too.
    e = emp.vacation_class[-1]
    what = {"exempt": "Exempt" if e["v"] else "Not exempt", "hours": f"{e['v']:g} hours counted as worked",
            "eligible": "Scheduled 40 hours a week" if e["v"] else "Not covered by the vacation policy"}[e["k"]]
    lb.add_entry(db, emp.work_email, "vacation", 0, "setting", e["from"] or lb._today(db, emp.work_email).isoformat(),
                 f"{what}{' from ' + ca_vacation._us(e['from']) if e['from'] else ''}: {e['note']}", me, sealed=True)
    db.flush()
    ca_vacation.sync(db, emp.work_email, me)
    db.commit()
    return {"email": emp.work_email, "history": emp.vacation_class}


@router.put("/ca-vacation/schedule")
def set_forty_hours(body: ScheduleIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Is this person regularly scheduled 40 hours a week? Full Time means yes
    until HR says otherwise here."""
    me = _me(user)
    emp = _ca_person(db, me, body, body.from_date)
    ca_vacation.set_schedule(db, emp, body.forty_hours, lb._valid_day(body.from_date), me, body.note.strip())
    return _ca_saved(db, emp, me)


@router.post("/ca-vacation/hours")
def add_counted_hours(body: AddedHoursIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Count hours of leave the law requires as worked (organ or bone marrow
    donor leave). A negative number corrects an earlier one."""
    me = _me(user)
    emp = _ca_person(db, me, body, body.date)
    try:
        ca_vacation.add_hours(db, emp, lb._valid_day(body.date), body.hours, me, body.note.strip())
    except ValueError as e:
        raise HTTPException(400, str(e))
    return _ca_saved(db, emp, me)


class WaiverIn(BaseModel):
    email: str
    starts_on: str
    reason: str


class WaiverDecisionIn(BaseModel):
    action: str                  # start | dismiss | end
    reason: str
    ends_on: str = ""
    offered_from: str = ""       # ending: the time off offered
    offered_to: str = ""


@router.get("/ca-vacation/report")
def ca_vacation_report(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Who is near or at their limit with nothing booked, vacation declined,
    and waivers - for the people in the caller's reach."""
    import ca_vacation_flow
    _glob, _companies, emps = _reach(db, user)
    if not ca_vacation.configs(db):
        return {"on": False}
    mine = {(e.work_email or "").lower() for e in emps}
    return {**ca_vacation_flow.report(db, emps, lb._today(db, _me(user))),
            "on": True, "missing": [p for p in ca_vacation.readiness(db) if p["email"] in mine and p["missing"]]}


@router.post("/ca-vacation/payout/{email}")
def record_ca_payout(email: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """HR: the unused vacation was paid with the final pay."""
    import ca_vacation_flow
    import exit_statement
    me = _me(user)
    emp = _ca_person(db, me, SimpleNamespace(email=email, note="paid"), "")
    ex = exit_statement.exit_of(db, emp)
    if not ex or not ex["lastDay"]:
        raise HTTPException(400, "No exit in progress for this person.")
    try:
        got = ca_vacation_flow.pay_out(db, emp, ex["lastDay"], me)
    except ValueError as e:
        raise HTTPException(400, str(e))
    exit_statement.record(db, emp, me, "vacation_paid", f"{float(got['hours']):.2f} hours of unused vacation paid with the final pay")
    db.commit()
    return {"ok": True}


def _waiver_out(w) -> dict:
    return {"id": w.id, "email": w.employee_email, "status": w.status, "startsOn": w.starts_on or "", "endsOn": w.ends_on or "",
            "reason": w.reason or "", "offeredDates": w.offered_dates or ""}


@router.post("/ca-vacation/waivers")
def start_ca_waiver(body: WaiverIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """HR lets someone keep earning past the cap, with a reason."""
    import ca_vacation_flow
    me = _me(user)
    emp = _ca_person(db, me, SimpleNamespace(email=body.email, note=body.reason), body.starts_on)
    try:
        w = ca_vacation_flow.start(db, emp.work_email, body.reason, me, from_day=body.starts_on)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.commit()
    return _waiver_out(w)


@router.post("/ca-vacation/waivers/{wid}")
def decide_ca_waiver(wid: str, body: WaiverDecisionIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """HR's answer to an open waiver (start / dismiss), or its end."""
    import ca_vacation_flow
    me = _me(user)
    w = db.query(models.VacationWaiver).filter(models.VacationWaiver.id == wid).with_for_update().first()
    if w is None:
        raise HTTPException(404, "Waiver not found")
    _require_manage(db, me, w.employee_email)
    if w.status != ("active" if body.action == "end" else "open"):
        raise HTTPException(409, "This waiver was already decided.")
    try:
        if body.action == "start":
            ca_vacation_flow.start(db, w.employee_email, body.reason, me, waiver=w)
        elif body.action == "dismiss":
            ca_vacation_flow.dismiss(db, w, body.reason, me)
        elif body.action == "end":
            ca_vacation_flow.end(db, w, body.ends_on, body.offered_from, body.offered_to, body.reason, me)
        else:
            raise HTTPException(400, "Pick what to do with the waiver.")
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.commit()
    return _waiver_out(w)


@router.put("/ca-vacation/exempt")
def set_exempt(body: ExemptIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Payroll's exempt answer for one person, from a date. HR only, with a
    reason; earlier answers are kept."""
    me = _me(user)
    emp = _ca_person(db, me, body, body.from_date)
    ca_vacation.set_class(emp, "exempt", body.exempt, lb._valid_day(body.from_date), me, body.note.strip())
    return _ca_saved(db, emp, me)


# ── Year end (Neil, Oct 27 2026 - leave_year_end.py) ────────────────────────
# Use It Or Lose It by default; per company and bucket a company may carry
# everything or up to a cap. California vacation never expires (the law).

def _company_param(db: Session, company: str) -> str:
    cid = (company or "").strip()
    if cid and not db.query(models.HrEntity.id).filter(models.HrEntity.id == cid).first():
        raise HTTPException(404, "Company not found.")
    return cid


def _year_end_all(db: Session, user: dict) -> bool:
    """Every company at once: an administrator or Full HR whose reach is not
    limited to some companies (no company wall, no People scope)."""
    import hr_access
    from routers.timeclock import _manage_companies
    return hr_access.wide_hr(db, user) and _manage_companies(db, user) is None


def _year_end_companies(db: Session, user: dict) -> set:
    """The companies this caller settles year end for (the ONE scoped HR rule,
    hr_access.is_hr_for_company)."""
    import hr_access
    return {e.id for e in db.query(models.HrEntity).all() if hr_access.is_hr_for_company(db, user, e.id)}


def _require_year_end(db: Session, user: dict, cid: str) -> None:
    """HR for that company - its HR contact, or an administrator / Full HR
    grant whose scope and company walls cover it (hr_access). Every company
    at once (cid '') needs an unrestricted caller."""
    import hr_access
    if not cid:
        if _year_end_all(db, user):
            return
        raise HTTPException(403, "Year-end balances for every company need company-wide HR access.")
    if _me(user) in hr_access.hr_contacts(db, cid):
        return
    if not hr_access.is_hr_for_company(db, user, cid):
        raise HTTPException(403, "Year-end balances are for HR.")
    from routers.timeclock import _require_company_manage
    _require_company_manage(user, db, cid, "the leave year end")


def _year_end_settings(db: Session, cid: str) -> dict:
    return {**lye.config(db, cid), "company": cid,
            "hasOverride": scoped_settings.has_override(db, lye.SETTING_KEY, cid),
            "modes": [{"id": m, "label": lye.MODE_LABEL[m]} for m in lye.MODES],
            "legal": [{"state": k, "note": v} for k, v in lye.NO_FORFEIT_VACATION.items()],
            "companies": [{"id": e.id, "name": e.name or ""}
                          for e in db.query(models.HrEntity).order_by(models.HrEntity.name).all()]}


@router.get("/year-end/settings")
def get_year_end_settings(company: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    cid = _company_param(db, company)
    _require_year_end(db, user, cid)
    return _year_end_settings(db, cid)


class YearEndIn(BaseModel):
    vacationMode: str = "reset"
    vacationCap: float = 0
    vacationCapUnit: str = "hours"
    vacationYear: str = "calendar"
    sickMode: str = "reset"
    sickCap: float = 0
    sickCapUnit: str = "hours"
    reset: bool = False          # a company: drop its own and follow the default


@router.put("/year-end/settings")
def save_year_end_settings(body: YearEndIn, company: str = "", user: dict = Depends(get_current_user),
                           db: Session = Depends(get_db)):
    """The default for every company (company '') or one company's own. A
    rule that shapes everyone's balance, so administrators and Full HR only -
    and a company-limited administrator changes only their own companies."""
    me, cid = _me(user), _company_param(db, company)
    _require_global(db, me)
    from routers.timeclock import _require_company_manage
    _require_company_manage(user, db, cid, "the leave year-end rule")
    if body.reset and cid:
        scoped_settings.reset(db, lye.SETTING_KEY, cid)
    else:
        try:
            cfg = lye.clean(body.model_dump(exclude={"reset"}))
        except ValueError as e:
            raise HTTPException(400, str(e))
        scoped_settings.save(db, lye.SETTING_KEY, cid, cfg, me)
    db.commit()
    return _year_end_settings(db, cid)


@router.get("/year-end/preview")
def year_end_preview(company: str = "", period: str = "next", user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """What a company's year end will do (period 'next', from today's
    balances) or did / still owes (period 'last'). company '' = everyone,
    for an administrator or Full HR."""
    cid = _company_param(db, company)
    glob = _year_end_all(db, user)
    mine = set() if glob else _year_end_companies(db, user)
    if not cid and not glob and mine:
        cid = sorted(mine)[0]          # an HR contact / scoped HR opens on their own company
    _require_year_end(db, user, cid)
    if period not in ("next", "last"):
        raise HTTPException(400, "period is next or last")
    if not lb.any_cutover(db):
        raise HTTPException(400, "Set the balance start date first.")
    out = lye.preview(db, cid if cid else None, period)
    out["canAll"] = glob
    out["companies"] = [{"id": e.id, "name": e.name or ""}
                        for e in db.query(models.HrEntity).order_by(models.HrEntity.name).all()
                        if glob or e.id in mine]
    return out


class YearEndApplyIn(BaseModel):
    company: str = ""


@router.post("/year-end/apply")
def year_end_apply(body: YearEndApplyIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Settle the year that has ended now, instead of waiting for the daily
    pass (which settles each one for 45 days after it). Writes only what is
    still owed - running it again changes nothing."""
    me, cid = _me(user), _company_param(db, body.company)
    _require_year_end(db, user, cid)
    if not lb.any_cutover(db):
        raise HTTPException(400, "Set the balance start date first.")
    out = lye.apply_people(db, lye.people(db, cid if cid else None), me)
    return {**out, "preview": lye.preview(db, cid if cid else None, "last")}
