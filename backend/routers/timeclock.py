"""Time tracking - punch in/out with geofencing (SwipeClock replacement).

Design decisions are research-backed (Jul 2026 deep-research pass):
- SOFT gate: out-of-fence punches are recorded and flagged for review, never
  blocked. Hard gates fight browser geolocation (desktops return coarse
  Wi-Fi/IP fixes) - BuddyPunch only sustains blocking by requiring a native app.
- Accuracy credit (verbatim SwipeClock behavior): a punch counts as in-fence
  when distance − reported_accuracy ≤ site radius, so GPS drift doesn't create
  false flags.
- Intelligent clock: the API tells the client which punch kinds are currently
  valid; the server enforces the same state machine.
- Missed punches are detect-surface-correct: employees may backfill their own
  gap only through a punch fix request (an offline-queued punch syncs as
  source=offline), managers may add/adjust/void with a full
  audit trail (original_at frozen, voided rows retained).
- NO rounding (exact minutes are always wage-and-hour-safe) and NO automatic
  break deduction - breaks exist only as explicit punches. Compliance items
  (WA/OR break policy, retention windows) are open questions for counsel.
"""
import base64
import csv
import hashlib
import io
import ipaddress
import json
import math
import os
import secrets
import re
import uuid
from time import monotonic as _monotonic
from types import SimpleNamespace
from datetime import datetime, timedelta, timezone, date
from typing import List, Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import StreamingResponse, PlainTextResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session
from sqlalchemy import func
from sqlalchemy import text as _sa_text
from sqlalchemy.exc import IntegrityError, OperationalError

from database import get_db
from notify_company import notification_company
import payroll_staff
import people_guard
import scoped_settings
from auth import (get_current_user, require_level_or_module, require_administrator,
                  require_module_grant, _module_level, _LEVELS,
                  _MODULE_LEVEL_RANK)
from models import (TimePunch, TimeScreenshot, TimeOffRequest, TimeApproval, TimeBod,
                    AgentDevice, AgentPairing, AgentRelease, LiveSession, Shift, ShiftGroup, ShiftGroupMember,
                    ShiftAssignment, ScheduledShift, PayrollRate, HrWorkSite, NexusEmployee,
                    TrackConsent, TrackSession, TrackPing, MonitoringPolicy, MonitoringConsent,
                    PunchRequest, AgentActivity, AppRating, NexusGroup, NexusGroupMember,
                    NexusSetting, NexusNotification, HrCompanyHoliday, NexusRole, ScheduleDayNote,
                    ShiftAvailability, TimecardNote, TimecardBonus, PayrollRateHistory, ShiftAvailabilityDate,
                    ShiftAvailabilityPref, TimeEntryBatch, AuditLog)
from routers.hr import company_sites, allowed_site_ids as _allowed_site_ids, _hr_notify, _storage_headers, _SUPABASE_URL, _DOC_BUCKET, _SHOT_BUCKET, sync_comp_from_rate
from client_ip import client_ip as _trusted_ip
from routers.stepup import require_stepup


def _client_meta(request) -> tuple:
    """(ip, user_agent) for a punch / consent record. The IP is the one
    client_ip vouches for (the right-hand end of X-Forwarded-For past the
    Cloudflare hops), not the first hop - which is whatever the caller sent,
    and showed odd addresses on punches (Neil, Oct 18 2026)."""
    if request is None:
        return "", ""
    return _trusted_ip(request), (request.headers.get("user-agent", "") or "")[:300]
from currency import is_currency
import ca_breaks
import payroll_codes
import pay_premiums
import india_contractor_pay
import workflows
import time_off_marks
from shift_day import shift_day as _shift_day, shift_bounds_by_day as _shift_bounds_by_day
import shift_log
import scheduled_punch_out
import shift_group_departments as _sgd

router = APIRouter(prefix="/timeclock", tags=["timeclock"])

# Managers (level 3+) OR anyone granted the HR module can review the team.
require_team_read = require_level_or_module(3, "hr", "viewer")
require_team_write = require_level_or_module(3, "hr", "editor")

# Employee Tracking (disclosed monitoring) is a grant-driven module (Aug 13). IT
# Admin / Global Admin always have it (require_module_grant's bypass); otherwise an
# Access-Group grant on "employee-tracking" opens it, tiered by level:
#   viewer = watch live, coverage, screenshots, see enrolled devices;
#   full   = remote CONTROL, edit the monitoring policy, enroll/assign/revoke PCs.
# NOTE: unlike require_team_read, a plain manager/supervisor role does NOT open the
# screen - only an explicit grant does (or admin) - matching its grant-driven
# sidebar/route visibility.
_tracking_viewer_grant = require_module_grant("employee-tracking", "viewer")
_tracking_full_grant   = require_module_grant("employee-tracking", "full")


def _tracking_reach(user: dict, db: Session) -> dict:
    """The grant's REACH on the monitoring routes only (11/12/2026), the
    Workforce Scorecard's rule: Viewer = direct reports (what every manager
    has), Editor = the whole reporting line, Full = the company (inside the
    walls). Read by _visible_emails like `_deleg` and `_sched_extra`; never
    set on a time sheet, payroll or approval route."""
    rank = _module_level(user["email"], "employee-tracking", db)
    if rank >= _MODULE_LEVEL_RANK["full"]:
        user["_tracking_reach"] = "company"
    elif rank >= _MODULE_LEVEL_RANK["editor"]:
        user["_tracking_reach"] = "line"
    return user


def require_tracking(user: dict = Depends(_tracking_viewer_grant), db: Session = Depends(get_db)) -> dict:
    return _tracking_reach(user, db)


def require_tracking_full(user: dict = Depends(_tracking_full_grant), db: Session = Depends(get_db)) -> dict:
    return _tracking_reach(user, db)
# Monitoring data is Workforce Analytics' alone (Neil, 10/29/2026: "only
# those who should have access to it" - it moved into Team, which everyone
# has). Coverage, top apps, app ratings, alerts, saved views, the location
# trail, punch locations and the crew map used to be shared with every
# manager and HR grant (their team, or the whole company for an unrestricted
# HR grant); now they take the Employee Tracking grant or administrator, like
# the screen. The viewer's team scope (_visible_emails) still applies on top.
# Give a manager the grant to restore their view. The names stay so the
# routes read as before.
require_tracking_read       = require_tracking
require_tracking_read_write = require_tracking_full


def _schedulers(g) -> list:
    """A shift group's schedulers (lowercased emails)."""
    try:
        v = json.loads(getattr(g, "scheduler_emails", "") or "[]")
    except (TypeError, ValueError):
        return []
    return [str(e).strip().lower() for e in v if str(e).strip()] if isinstance(v, list) else []


def _weather_deciders(g) -> list:
    """Who makes this group's weather call (lowercased emails) - see
    models.ShiftGroup.weather_decider_emails. Empty = nobody named."""
    try:
        v = json.loads(getattr(g, "weather_decider_emails", "") or "[]")
    except (TypeError, ValueError):
        return []
    return [str(e).strip().lower() for e in v if str(e).strip()] if isinstance(v, list) else []


def _groups_by_name(db: Session) -> list:
    """Every shift group, by name - read once per request (12/29/2026, the
    planner review: the schedule dependency asked for the teams to find the
    caller's own, and the route asked for them again to draw the grid). The
    rows are the session's own; the list is a copy."""
    import request_memo
    return list(request_memo.get(db, "timeclock.shift_groups_by_name",
                                 lambda: db.query(ShiftGroup).order_by(ShiftGroup.name).all()))


def _scheduled_groups(db: Session, email: str) -> list:
    """The shift groups this person schedules, by name."""
    email = (email or "").lower()
    return [g for g in _groups_by_name(db) if email in _schedulers(g)]


# Changing shifts is a manager's job (Neil, Sep 29: "Employees should not be
# able to make changes to shifts for anytime and for any reason"). Every
# route that writes a schedule, a preset, a group, a default assignment or
# the shift-request settings - or decides a shift request - requires role
# level >= SHIFT_MANAGE_LEVEL. An HR-module grant or being named a group's
# scheduler no longer confers write on its own; both still confer READ.
SHIFT_MANAGE_LEVEL = 3
SHIFT_MANAGE_DENIED = "Only managers and above can change shifts."

# The Shift Planner grant (Pranshu, 11/10/2026): an Access Group grant on
# module "shifts" lets someone BELOW Manager run the planner without the
# Manager role. Viewer opens the planner for the teams they are named
# Scheduler on; Editor adds, edits and shares those teams' shifts; Full also
# clears and imports and changes who is on those teams; Owner acts as a
# manager inside Shifts for their company's people (swap / offer / open-shift
# decisions, weather calls, renaming and archiving their teams). Never Time
# Sheets, pay, labor cost, shift types or Settings. The rank rides the user
# dict as `_shift_rank`, set only by the shift dependencies below and only
# for callers under Manager - a Manager's path is unchanged.
SHIFT_GRANT = "shifts"
GRANT_EDITOR, GRANT_FULL, GRANT_OWNER = (_MODULE_LEVEL_RANK[k] for k in ("editor", "full", "owner"))


def _shift_rank(user: dict) -> int:
    return int(user.get("_shift_rank", 0) or 0)


def _grant_only(user: dict) -> bool:
    """Shift rights that come from the Shift Planner grant alone."""
    return int(user.get("level", 0)) < SHIFT_MANAGE_LEVEL and _shift_rank(user) > 0


def can_manage_shifts(user: dict) -> bool:
    return int(user.get("level", 0)) >= SHIFT_MANAGE_LEVEL or _shift_rank(user) >= GRANT_OWNER


def can_build_schedule(user: dict) -> bool:
    """May add, edit and share shifts (inside the caller's write scope)."""
    return can_manage_shifts(user) or _shift_rank(user) >= GRANT_EDITOR


def require_shift_rank(user: dict, rank: int) -> None:
    """403 for a grant-only caller below `rank` (Full: Clear Week, Import)."""
    if _grant_only(user) and _shift_rank(user) < rank:
        raise HTTPException(status_code=403, detail="Your Shift Planner access does not include this.")


def require_own_team(db: Session, user: dict, group_id: str) -> None:
    """A Shift Planner Viewer / Editor / Full touches team-wide things (a day
    note, an open shift) only on the teams they are named Scheduler on; ''
    (every team) is never theirs. Managers and Owners are unchanged."""
    if not _grant_only(user) or _shift_rank(user) >= GRANT_OWNER:
        return
    if (group_id or "") not in {g.id for g in _scheduled_groups(db, user["email"])}:
        raise HTTPException(status_code=403, detail="That team is not one you schedule.")


def require_shift_manage(user: dict = Depends(get_current_user)):
    if not can_manage_shifts(user):
        raise HTTPException(status_code=403, detail=SHIFT_MANAGE_DENIED)
    return user


def _company_people(db: Session, user: dict) -> set:
    """Everyone in the caller's companies - a Shift Planner Owner's reach.
    The walls' scope when they are on, else the caller's own company."""
    from auth import company_scope
    cs = company_scope(user, db)
    if cs is None:
        me = db.query(NexusEmployee.company).filter(
            func.lower(NexusEmployee.work_email) == (user.get("email") or "").lower()).first()
        cs = {me.company} if me and me.company else set()
    if not cs:
        return set()
    return {(e.work_email or "").lower() for e in
            db.query(NexusEmployee.work_email).filter(NexusEmployee.company.in_(list(cs))).all() if e.work_email}


def _with_shift_scope(user: dict, db: Session, threshold: int):
    """The caller with their schedule reach, or None when they have none:
    the team audience (Manager, or an HR grant at `threshold`), plus the
    members of the groups they are named Scheduler on (`_sched_extra`), plus
    their company's people for a Shift Planner Owner. `_group_scheduler` =
    the reach comes ONLY from groups / the grant."""
    by_role = int(user.get("level", 0)) >= SHIFT_MANAGE_LEVEL
    rank = 0 if by_role or user.get("external") else _module_level(user["email"], SHIFT_GRANT, db)
    if rank:
        user = {**user, "_shift_rank": rank}
    team = by_role or _module_level(user["email"], "hr", db) >= threshold
    gids = [g.id for g in _scheduled_groups(db, user["email"])]
    if not gids and not rank:
        return user if team else None
    members = {(m.employee_email or "").lower() for m in
               db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id.in_(gids)).all()
               if m.employee_email} if gids else set()
    if rank >= GRANT_OWNER:
        members |= _company_people(db, user)
    # A grant holder's reach is their teams (and company for an Owner) -
    # never widened by an HR grant they also hold (review, 11/10/2026).
    # `_sched_groups` = the teams they are named Scheduler on, for the open
    # shifts of those teams (_open_row_mine; 12/29/2026, the planner review).
    return {**user, "_sched_extra": members, "_group_scheduler": not team or bool(rank),
            "_sched_groups": tuple(gids)}


def _schedule_dep(team_level: str):
    """Schedule access (Sep 29, Teams "scheduling owner" per team): the team
    audience as before, PLUS anyone named a scheduler on a shift group, for
    that group's members only, PLUS a Shift Planner grant holder (see
    SHIFT_GRANT). The user dict carries `_sched_extra`, which _visible_emails
    adds to the caller's scope - only on the schedule routes that use this
    dependency, never on timesheets or payroll.

    WRITE ("editor") additionally requires a manager or a Shift Planner
    Editor (can_build_schedule): a group scheduler or HR-grant holder
    without either keeps read-only access to the published schedule."""
    threshold = _MODULE_LEVEL_RANK[team_level]
    write = team_level == "editor"

    def _check(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
        scoped = _with_shift_scope(user, db, threshold)
        if write and not can_build_schedule(scoped or user):
            raise HTTPException(status_code=403, detail=SHIFT_MANAGE_DENIED)
        if scoped is None:
            raise HTTPException(status_code=401, detail="Insufficient permissions")
        return scoped
    return _check


def _shift_grant_dep(rank: int):
    """A Manager (unchanged), or a Shift Planner grant at `rank` or above
    carrying their schedule reach - for the team actions the grant opens."""
    def _check(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
        if int(user.get("level", 0)) >= SHIFT_MANAGE_LEVEL:
            return user
        scoped = _with_shift_scope(user, db, _MODULE_LEVEL_RANK["editor"])
        if scoped is None or _shift_rank(scoped) < rank:
            raise HTTPException(status_code=403, detail=SHIFT_MANAGE_DENIED)
        return scoped
    return _check


require_shift_owner = _shift_grant_dep(GRANT_OWNER)   # acts as a manager inside Shifts
require_shift_full = _shift_grant_dep(GRANT_FULL)     # changes who is on their teams


require_schedule_read = _schedule_dep("viewer")
require_schedule_write = _schedule_dep("editor")


# Approver delegation (Neil, Oct 17 2026): the APPROVAL routes only - the
# punch-fix / punch-edit / time-off queues and decisions, and Time Sheet
# review - add the people a live delegation hands the caller (`_deleg`,
# {employee: delegator}, read by _visible_emails). The level gate is the
# same require_team_* as before: a delegate who could not open these screens
# gets nothing (approval_delegation.can_approve). Payroll, timecards, pay and
# monitoring keep require_team_* and never see `_deleg`.
def _with_delegations(user: dict, db: Session) -> dict:
    import approval_delegation
    extra = approval_delegation.delegated_people(db, user.get("email") or "")
    return {**user, "_deleg": extra} if extra else user


def require_approval_read(user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    return _with_delegations(user, db)


def require_approval_write(user: dict = Depends(require_team_write), db: Session = Depends(get_db)):
    return _with_delegations(user, db)


def _delegated_for(user: dict, employee_email: str) -> str:
    """The delegator the caller stands in for on this person, '' if none."""
    return (user.get("_deleg") or {}).get((employee_email or "").strip().lower(), "")


def _mark_for(db: Session, user: dict, rows: list, key: str) -> list:
    """List rows the caller sees only through a delegation carry
    forEmail / forName - the "For <delegator>" chip."""
    if not user.get("_deleg"):
        return rows
    for r in rows:
        f = _delegated_for(user, r.get(key) or "")
        if f:
            r["forEmail"], r["forName"] = f, _display_name(db, f)
    return rows


def _decided_note(db: Session, user: dict, employee_email: str, note: str) -> str:
    """A decision note that says who a delegate decided it for."""
    f = _delegated_for(user, employee_email)
    if not f:
        return note
    import approval_delegation
    tag = f"Decided by {approval_delegation.by_for(db, user['email'], f)}."
    return f"{note} ({tag})" if note else tag


def _audit_delegated(db: Session, user: dict, employee_email: str, action: str, rtype: str, rid: str) -> None:
    f = _delegated_for(user, employee_email)
    if f:
        import approval_delegation
        approval_delegation.audit(db, user["email"], f, action, rtype, rid, employee_email)


def _approver_stand_ins(db: Session, employee_email: str, actor_email: str = "") -> list:
    """The live stand-ins of whoever a NEW request about this person routes
    to (their manager, HR contact, Backup Manager and on up) - named extra
    recipients of that ONE notice, never a broadcast."""
    import approval_delegation
    cands = set(_team_alert_recipients(db, employee_email, actor_email)) | set(_reporting_line(db, employee_email))
    return [dl for dl, _dg in approval_delegation.stand_ins(db, employee_email, cands)]


def _visible_emails(db: Session, user: dict):
    """Team-data scope. None = whole company (administrators, or anyone holding
    an UNRESTRICTED HR-module grant). An HR grant limited by company scopes
    (Neil, Aug 25 - hr_scope) yields the emails of those companies' people
    instead, which flows through every team surface built on this function
    (timesheet, payroll, exceptions, screenshots, monitoring, time off). A
    plain level-3 manager sees only their DIRECT reports (manager_email ==
    them) plus themself - the Manager Dashboard view.

    On the schedule routes (require_schedule_*), a group scheduler also gets
    their groups' members; one whose rights come only from groups gets just
    those members and themself.

    On the approval routes (require_approval_*), a live approver delegation
    adds the delegator's people (`_deleg`, approval_delegation.py) - only
    there, never on timecards, payroll or monitoring."""
    from auth import _module_level, hr_scope, is_team_scope
    deleg = user.get("_deleg")
    if deleg:
        base = _visible_emails(db, {k: v for k, v in user.items() if k != "_deleg"})
        return None if base is None else base | set(deleg)
    extra = user.get("_sched_extra")
    if extra is not None:
        if user.get("_group_scheduler"):
            return set(extra) | {(user.get("email") or "").lower()}
        base = _visible_emails(db, {k: v for k, v in user.items() if k != "_sched_extra"})
        return None if base is None else base | set(extra)
    reach = user.get("_tracking_reach")   # Workforce Analytics Editor / Full (_tracking_reach)
    if user.get("level", 0) >= 4 or reach == "company":
        # An Administrator sees their companies' people (plus their own
        # directs); only an unrestricted caller - a Super Administrator -
        # sees everyone (walled only once the walls are on - Pranshu, 11/11/2026).
        # People with no company are shared (auth.AdminScope), as in People.
        from auth import company_scope, admits_blank
        cscope = company_scope(user, db)
        if cscope is None:
            return None
        import backup_manager
        mine = backup_manager.managed_directly(db, user["email"]) | {(user["email"] or "").lower()}
        blank = admits_blank(cscope)
        return mine | {(e.work_email or "").lower() for e in db.query(NexusEmployee.work_email, NexusEmployee.company).all()
                       if e.work_email and ((e.company or "") in cscope or (blank and not (e.company or "")))}
    # Direct reports, plus anyone the caller is Backup Manager for - the
    # backup has the manager's rights over them (Neil, Oct 13).
    import backup_manager
    directs = backup_manager.managed_directly(db, user["email"])
    directs.add(user["email"])
    if reach == "line":
        from auth import team_emails
        directs |= team_emails(db, user["email"])
    # A company's HR contact is the lead approver for its people who have NO
    # manager on file (Neil, Oct 16: HR and the Global Admins decide then,
    # never "any manager") - their requests already reach the HR contact.
    from models import HrEntity
    _me = (user["email"] or "").lower()
    for ent in db.query(HrEntity).filter(func.lower(HrEntity.hr_contact_email) == _me).all():
        directs |= {(e.work_email or "").lower() for e in db.query(NexusEmployee)
                    .filter(NexusEmployee.company == ent.id, NexusEmployee.status.in_(["active", "onboarding"])).all()
                    if e.work_email and not (e.manager_email or "").strip()}
    if _module_level(user["email"], "hr", db) >= 1:
        scope = hr_scope(user, db)
        if scope is None:
            return None
        if is_team_scope(scope):          # People limited to their own team (Oct 6)
            return set(scope.emails) | directs   # managers: their whole team, not just directs
        company = {(e.work_email or "").lower() for e in db.query(NexusEmployee)
                   .filter(NexusEmployee.company.in_(scope)).all() if e.work_email}
        return company | directs   # a scoped admin is still a manager of their directs
    return directs


# Every pay figure a timecard, team or location payload can carry - removed
# whole (key and value) for a caller who may not see pay (_no_pay).
PAY_KEYS = frozenset({"pay", "rate", "rateSet", "rateSplits", "amount", "regPay", "otPay", "dtPay", "sickPay",
                      "vacationPay", "holidayPay", "totalPay", "hourlyRate", "dailyRate", "monthlySalary",
                      "salaryForPeriod", "weekendFloor", "deductionAmount", "weekendPay", "currency",
                      "deduct", "deduction", "bonus", "weekendBonus",
                      "diffPay", "callBackPay",
                      # CA meal / rest premiums (ca_breaks.py) - pay, like the rest.
                      "mealPremiumPay", "restPremiumPay",
                      "bonusPay",
                      # Salary advance repayments (salary_advance.py, Oct 27) -
                      # the lines go whole, with the deduction and net pay.
                      "advanceRepayments", "advanceRepayment", "netPay",
                      # India Contractor Extra Time (india_contractor_pay.py, Oct 27 2026).
                      "extraPay", "extraTimePay", "hourlyEquivalent"})


def strip_pay(o):
    if isinstance(o, dict):
        return {k: strip_pay(v) for k, v in o.items() if k not in PAY_KEYS}
    if isinstance(o, list):
        return [strip_pay(v) for v in o]
    return o


def _pay_hidden(db: Session, user: dict) -> bool:
    """The manager tier never sees pay (Pranshu, 10/06) - hours, punches and
    locations only. Pay is HR's: Global Admins, or the People grant below
    manager tier."""
    from auth import hr_team_limited
    return hr_team_limited(user)


def _no_pay(db: Session, user: dict, payload):
    """`payload` with every pay figure removed when _pay_hidden(caller)."""
    if not _pay_hidden(db, user):
        return payload
    out = strip_pay(payload)
    if isinstance(out, dict):
        out["payHidden"] = True
    return out


def _refuse_pay_export(db: Session, user: dict) -> None:
    if _pay_hidden(db, user):
        raise HTTPException(403, "Managers see their team's hours only - payroll files carry pay")


def require_team_read_pay(user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    """require_team_read, minus the manager tier: for the payroll FILES
    (CSV / QuickBooks / Intacct), which are pay."""
    _refuse_pay_export(db, user)
    return user

KINDS = ("in", "out", "break_start", "break_end")


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


def _parse_iso(s: str) -> Optional[datetime]:
    try:
        return datetime.strptime(s[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def _local_date(utc_iso: str, tz_offset_min: int) -> str:
    """JS getTimezoneOffset(): UTC − local, so local = UTC − offset."""
    dt = _parse_iso(utc_iso) or datetime.now(timezone.utc)
    return (dt - timedelta(minutes=tz_offset_min)).strftime("%Y-%m-%d")


def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def _soft_gate(d: float, radius: int, accuracy_m: int, base: dict) -> dict:
    """Shared soft-gate verdict: in_fence / out_of_fence / low_accuracy, with the
    same GPS-accuracy credit (capped at 150 m) used for work sites and personal
    geofences alike."""
    acc = max(0, int(accuracy_m or 0))
    if acc > 500:
        return {**base, "geo_status": "low_accuracy"}
    effective = max(0.0, d - min(acc, 150))
    return {**base, "geo_status": "in_fence" if effective <= radius else "out_of_fence"}


def _has_fence(site) -> bool:
    """A work site that is on the map (both coordinates parse)."""
    try:
        float(site.latitude), float(site.longitude)
        return True
    except (TypeError, ValueError):
        return False


_NO_LOCATION = {"geo_status": "no_location", "work_site_id": "", "work_site_name": "", "distance_m": 0}

# A punch is NEVER refused for want of a location (Visesh, Oct 20 2026 -
# replaces the one-day "Require Location to Punch" switch): it records and the
# Time Sheet says why there is none. "location_off" = the person's browser has
# location blocked for Nexus; "no_location" = no fix (timeout, no GPS, etc.).
_LOCATION_OFF = {**_NO_LOCATION, "geo_status": "location_off"}


def _has_coords(lat, lng) -> bool:
    """Both coordinates present and numeric - what "the punch has a location"
    means."""
    try:
        return bool((lat or "").strip() and (lng or "").strip()
                    and math.isfinite(float(lat)) and math.isfinite(float(lng)))
    except (TypeError, ValueError, AttributeError):
        return False


# A fix rougher than this is a computer's network guess, not GPS: a phone or a
# laptop with GPS reads 4-50 m; a desktop's Wi-Fi / IP estimate 150 m or worse
# (Miranda at GS Murrieta, Nov 2026: 176-239 m, always ~400 m from the store).
ROUGH_FIX_M = 100


def _ip_in(ip: str, spec: str) -> bool:
    """The address is one of a site's office addresses (IPs or CIDRs,
    separated by commas or spaces). An IPv4 address seen as IPv6
    (::ffff:a.b.c.d) still matches."""
    try:
        addr = ipaddress.ip_address((ip or "").strip())
    except ValueError:
        return False
    if addr.version == 6 and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    for part in re.split(r"[,\s]+", spec or ""):
        try:
            if part and addr in ipaddress.ip_network(part, strict=False):
                return True
        except ValueError:
            continue
    return False


# Nexus learns each location's office network by itself (Pranshu, 12/01/2026:
# "it is not feasible for admins ... to save the internet address for all
# locations"): an address is a location's when PRECISE GPS punches from it put
# people inside that location's fence - at least LEARN_MIN_PEOPLE different
# people or LEARN_MIN_DAYS different days in the last LEARN_WINDOW_DAYS - and
# no precise punch from it ever landed far from every site. A phone carrier's
# shared address (one person, one day, seen all over a region) never
# qualifies; a rough punch never teaches, so the rule cannot feed itself.
# Prod, 12/01/2026: every store's address qualifies (Temecula 5 people / 29
# days, Escondido 3 / 35, Murrieta 2 / 2); carrier addresses are 1 / 1.
LEARN_WINDOW_DAYS = 60
LEARN_MIN_PEOPLE = 2
LEARN_MIN_DAYS = 3
# Only a punch this far from the nearest site proves an address is shared. A
# near miss from the office itself is a computer's guess at the edge of
# "precise" (prod, 12/15/2026: one 100 m desktop fix 416 m from GS Murrieta,
# from the store's own address, unlearned it for every desk punch there).
SHARED_AWAY_M = 1000
_LEARN_TTL_SEC = 600
_learned_cache: dict = {}   # ip -> (expires, frozenset of site ids); per worker


def _learned_site_ids(db: Session, ip: str) -> frozenset:
    """The sites this address has been learned for (see LEARN_*)."""
    now = _monotonic()
    hit = _learned_cache.get(ip)
    if hit and hit[0] > now:
        return hit[1]
    since = (datetime.now(timezone.utc) - timedelta(days=LEARN_WINDOW_DAYS)).strftime("%Y-%m-%dT%H:%M:%S")
    rows = (db.query(TimePunch.work_site_id, TimePunch.geo_status, TimePunch.employee_email, TimePunch.local_date,
                     TimePunch.distance_m)
            .filter(TimePunch.ip == ip, TimePunch.voided == 0, TimePunch.at >= since,
                    TimePunch.lat != "", TimePunch.accuracy_m > 0, TimePunch.accuracy_m <= ROUGH_FIX_M)
            .all())
    seen: dict = {}
    shared = False
    for site_id, status, email, day, dist in rows:
        if status == "no_site" or (status == "out_of_fence" and int(dist or 0) > SHARED_AWAY_M):
            shared = True          # precise GPS put someone elsewhere on this address
            break
        if status == "in_fence" and site_id:
            people, days = seen.setdefault(site_id, (set(), set()))
            people.add((email or "").lower())
            days.add(day)
    ids = frozenset() if shared else frozenset(
        sid for sid, (people, days) in seen.items()
        if len(people) >= LEARN_MIN_PEOPLE or len(days) >= LEARN_MIN_DAYS)
    if len(_learned_cache) > 5000:
        _learned_cache.clear()
    _learned_cache[ip] = (now + _LEARN_TTL_SEC, ids)
    return ids


def _site_by_ip(ctx: dict, ip: str):
    """The site whose office network this punch came from - learned from its
    punches, or typed as its Office Internet Address - or None. Only the
    person's company sites count; among several, one of their own wins."""
    learned = ctx["learn"](ip) if ctx.get("learn") else frozenset()
    mine = ctx.get("mine") or set()
    hits = [s for s in ctx.get("all_sites") or []
            if s.id in learned or _ip_in(ip, getattr(s, "office_ips", "") or "")]
    hits.sort(key=lambda s: (s.id not in mine, s.name or ""))
    return hits[0] if hits else None


def _on_office_network(site, plat=None, plng=None) -> dict:
    d = 0
    if plat is not None and _has_fence(site):
        d = int(round(_haversine_m(plat, plng, float(site.latitude), float(site.longitude))))
    return {"geo_status": "in_fence", "work_site_id": site.id, "work_site_name": site.name or "", "distance_m": d}


def _location_trail_on(db: Session, email: str) -> bool:
    """Location Trail While Clocked In is on for this person's company
    (routers/location_trail.py stores the web pings)."""
    from routers.shift_requests import settings_for as _sr_settings_for
    try:
        return bool(_sr_settings_for(db, email).get("locationTrailOn"))
    except Exception:
        return False


def _geo_preload(db: Session, emps: list) -> dict:
    """What _geo_context reads per person, read once for a whole list."""
    return {"emps": {(e.work_email or "").lower(): e for e in emps}, "company": {},
            "sites": {s.id: s for s in db.query(HrWorkSite).all()}}


def _geo_context(db: Session, email: str = "", pre: dict = None) -> dict:
    """What this person's punches are judged against, loaded ONCE per request
    (a timecard judges every punch in the period): every mapped site on their
    company's list plus any site HR picked for them, which of those are
    theirs, and whether they work remote.

    Where a punch was is decided by the address it was made at, not by a
    per-person list (Neil / Charmi, Sep 30): Jeremy's punches at PBK Residence
    read "Out of Location - nearest RJK DRK Residence 73.3 km" because PBK was
    not on his list, although the map drew his pin inside PBK's fence. The
    company scoping stays (Neil, Sep 25: a Sacred Natural punch must not
    resolve to a Greens office - company_sites falls back to all sites for an
    unconfigured company). Only MAPPED sites can be judged; a site with no
    coordinates is skipped, never a reason to call a GPS punch "Location off"."""
    emp = None
    if pre is not None:
        emp = pre["emps"].get((email or "").lower())
    elif email:
        emp = (db.query(NexusEmployee)
               .filter(func.lower(NexusEmployee.work_email) == email.lower()).first())
    if emp is None:
        sites, mine = list(pre["sites"].values()) if pre is not None else db.query(HrWorkSite).all(), set()
    else:
        mine = set(_allowed_site_ids(emp))
        co = emp.company or ""
        if pre is None:
            sites = list(company_sites(db, co))
        else:
            if co not in pre["company"]:
                pre["company"][co] = list(company_sites(db, co))
            sites = list(pre["company"][co])
        missing = [i for i in mine if all(s.id != i for s in sites)]
        if missing:
            sites += ([pre["sites"][i] for i in missing if i in pre["sites"]] if pre is not None
                      else db.query(HrWorkSite).filter(HrWorkSite.id.in_(missing)).all())
    return {"sites": [s for s in sites if _has_fence(s)], "mine": mine,
            "all_sites": sites, "learn": lambda ip: _learned_site_ids(db, ip),
            "remote": bool(emp and (emp.work_remote or 0)),
            # Hybrid (work_remote 2): remote allowed, but at a site the BOD/EOD tag names it.
            "hybrid": bool(emp and int(emp.work_remote or 0) == 2)}


def _judge(plat: float, plng: float, accuracy_m: int, ctx: dict, ip: str = "") -> dict:
    """Where ONE punch was, judged on its own coordinates.

    - Inside any company site's fence -> in_fence AT THAT SITE. Where fences
      overlap, one of the person's own sites wins, then the closest.
    - Inside none -> out_of_fence: "Out of Location". The nearest site and its
      distance ride along for the reviewer, never as the location (and never
      as the site the time is billed to - see _seg_site).
    - Remote people are fine anywhere (Neil, Sep 19); at a site they still
      resolve to it, so billable time per property keeps working.
    - Coordinates but no mapped site -> no_site, not "Location off": the
      browser DID share where it was.
    GPS accuracy gets a credit capped at 150 m (SwipeClock parity). A fix worse
    than 500 m is too rough to put the punch AT a site (low_accuracy) - unless
    even the whole error circle misses every fence, which is a certain Out of
    Location (a laptop 70 km away with a +/-2 km IP fix is not "approximately"
    at the office).
    A ROUGH fix (worse than ROUGH_FIX_M - a computer with no GPS) made from
    a site's office internet address is at that site (Pranshu, 12/01/2026).
    A precise fix is never overruled by the network: GPS decides."""
    remote = ctx.get("remote")
    mine = ctx.get("mine") or set()
    acc = max(0, int(accuracy_m or 0))
    if acc > ROUGH_FIX_M and ip:
        office = _site_by_ip(ctx, ip)
        if office is not None:
            return _on_office_network(office, plat, plng)
    nearest = None      # (distance, site)
    inside = None       # (not mine, distance, site)
    maybe_inside = False
    for s in ctx.get("sites") or []:
        d = _haversine_m(plat, plng, float(s.latitude), float(s.longitude))
        radius = max(25, int(s.radius_m or 150))
        if nearest is None or d < nearest[0]:
            nearest = (d, s)
        if acc <= 500 and max(0.0, d - min(acc, 150)) <= radius:
            key = (s.id not in mine, d, s)
            if inside is None or key[:2] < inside[:2]:
                inside = key
        if d - acc <= radius:
            maybe_inside = True
    if inside:
        _, d, s = inside
        return {"geo_status": "in_fence", "work_site_id": s.id, "work_site_name": s.name or "", "distance_m": int(round(d))}
    if remote:
        return {"geo_status": "remote", "work_site_id": "", "work_site_name": "Remote", "distance_m": 0}
    if nearest is None:
        return {"geo_status": "no_site", "work_site_id": "", "work_site_name": "", "distance_m": 0}
    d, s = nearest
    return {"geo_status": "low_accuracy" if (acc > 500 and maybe_inside) else "out_of_fence",
            "work_site_id": s.id, "work_site_name": s.name or "", "distance_m": int(round(d))}


def _geofence(db: Session, lat, lng, accuracy_m: int, email: str = "", ctx: dict = None, ip: str = "") -> dict:
    """Soft-gate verdict for a punch (see _judge). Pass `ctx` (_geo_context)
    when judging many punches for one person, and the punch's `ip` so a
    computer with no GPS on a site's office network reads as at the site.
    No coordinates: that site when the address matches, else no_location -
    the CALLER keeps "Location Off" for a browser with location blocked
    (never overruled by the network: Pranshu, 12/01/2026)."""
    if not _has_coords(lat, lng):
        if ip:
            office = _site_by_ip(ctx if ctx is not None else _geo_context(db, email), ip)
            if office is not None:
                return _on_office_network(office)
        return dict(_NO_LOCATION)
    return _judge(float(lat), float(lng), accuracy_m, ctx if ctx is not None else _geo_context(db, email), ip=ip)


def _manager_set_site(p) -> bool:
    """A manager put this punch at a site by hand - keep it as stamped. Rows
    from before site_set_by existed are recognized by the stamp that edit
    wrote (adjusted, in_fence at exactly 0 m)."""
    if (getattr(p, "site_set_by", "") or "").strip():
        return True
    return bool((p.adjusted_by or "").strip() and p.geo_status == "in_fence"
                and (p.work_site_id or "").strip() and int(p.distance_m or 0) == 0)


def _live_geo(db: Session, email: str, punches: list, pre: dict = None) -> dict:
    """Every located punch judged NOW, from its own coordinates, against the
    person's allowed sites as they stand today (Charmi, Sep 29).

    The verdict used to be stamped once, at punch time, against whatever sites
    were mapped that day - so a week punched before Temecula was on the map
    read "Menifee" forever, and a punch made before any site existed read
    "Location off" forever. The coordinates are the truth; the stored stamp is
    only a fallback for punches with none. Manager-set sites are kept. The
    stored rows are never touched.
    Returns {punch_id: geo dict} for the punches it judged."""
    todo = [p for p in punches if (p.lat or "").strip() and (p.lng or "").strip() and not _manager_set_site(p)]
    if not todo:
        return {}
    ctx = _geo_context(db, email, pre)
    out = {}
    for p in todo:
        g = _geofence(db, p.lat, p.lng, int(p.accuracy_m or 0), ctx=ctx, ip=p.ip or "")
        if g["geo_status"] != "no_location":
            out[p.id] = g
    return out



def _us_distance(meters: float) -> str:
    """Meters as US readers expect them (Oct 2 - "we don't want it in km"):
    miles from a tenth of a mile up, feet below. Same rule as the screens'
    frontend/src/lib/distance.js. Storage and the geofence math stay metric."""
    m = max(0.0, float(meters or 0))
    mi = m / 1609.344
    if mi >= 0.1:
        return f"{round(mi):,} mi" if mi >= 10 else f"{mi:z.1f} mi"
    return f"{round(m / 0.3048):,} ft"


def _notify_out_of_fence(db: Session, emp, row, geo: dict) -> None:
    """Bell + email to the manager for one out-of-fence punch. The email is
    best-effort on a thread (Graph is outbound HTTP; a punch must never wait
    on it or fail because of it)."""
    who = f"{emp.first_name} {emp.last_name}".strip() or emp.work_email
    verb = "punched in" if row.kind == "in" else "punched out"
    site = geo.get("work_site_name") or "the nearest location"
    dist = int(geo.get("distance_m") or 0)
    when = _fmt_local(row.at, row.tz_offset_min or 0)
    # One notice per person per day, growing with each punch outside the
    # fence (Neil, Oct 14 2026: "spammy" - it was a notice AND an email for
    # every punch). The email goes with the first of the day only.
    from notify_rollup import upsert_rollup
    first = upsert_rollup(
        db, recipient=emp.manager_email, key=f"fence:{(emp.work_email or '').lower()}:{row.local_date}",
        title=f"Out-of-Fence Punches - {who}",
        line=f"{verb.capitalize()} at {when}, {_us_distance(dist)} from {site}.",
        action=_timecard_action(db, emp.work_email, row.local_date),
        company=notification_company(db, emp.manager_email))
    if not first:
        return
    try:
        from graph_mail import graph_configured, send_mail, DEFAULT_FROM_EMAIL, GraphMailError  # noqa: F401
    except Exception:
        return
    if not graph_configured():
        return
    lat, lng = (row.lat or "").strip(), (row.lng or "").strip()
    # The link opens the punch on the person's timecard in Nexus - the map
    # there shows it against the geofence (Neil, 10/08: "needs to link to her
    # location punch page on Nexus rather than opening Google Maps").
    link = _timecard_url(db, emp.work_email, row.local_date)
    html = (f"<p>{who} <b>{verb}</b> at <b>{when}</b> outside the geofence.</p>"
            f"<p>Nearest location: <b>{site}</b> - {_us_distance(dist)} away"
            f"{' (GPS accuracy ±' + _us_distance(row.accuracy_m) + ')' if row.accuracy_m else ''}.</p>"
            + (f"<p>Location: {lat}, {lng}</p>" if lat and lng else "<p>No coordinates were captured.</p>")
            + f"<p><a href='{link}' style='display:inline-block;padding:9px 16px;background:#166534;color:#fff;"
              f"border-radius:8px;text-decoration:none;font-weight:600'>Review the Punch in Nexus</a></p>"
            + f"<p style='color:#6b7280;font-size:12px'>Or open Nexus - People - Time - {who}'s time sheet.</p>")
    subject = f"Out-of-Fence Punch: {who} {verb} at {when}"
    to = [emp.manager_email]

    def _send():
        try:
            send_mail(from_email=DEFAULT_FROM_EMAIL, to=to, cc=None, subject=subject, html=html)
        except Exception as e:  # GraphMailError or network - never surfaces to the punch
            print(f"[timeclock] out-of-fence email to {to} failed: {e}")

    import threading
    threading.Thread(target=_send, daemon=True).start()


def _fmt_local(iso: str, tz_offset_min: int) -> str:
    """'09/23/2026 7:40 PM' in the punch's own local time (tz_offset_min is the
    browser's getTimezoneOffset: minutes to ADD to local to reach UTC)."""
    t = _parse_iso(iso)
    if t is None:
        return iso or ""
    local = t - timedelta(minutes=int(tz_offset_min or 0))
    return local.strftime("%m/%d/%Y %I:%M %p").replace(" 0", " ")   # MM/DD/YYYY h:mm AM/PM


def _is_remote(db: Session, email: str) -> bool:
    emp = (db.query(NexusEmployee)
           .filter(func.lower(NexusEmployee.work_email) == email.lower()).first())
    return bool(emp and (emp.work_remote or 0))


def _geofence_site(db: Session, plat: float, plng: float, accuracy_m: int, sites=None) -> dict:
    """Soft-gate against the nearest geofenced HrWorkSite ONLY - never a personal
    geofence. This is the attribution used for billable-time-per-location, where
    a worker who moves between rental properties must resolve to the actual
    property site, not their personal 'assigned work location'. Pass a preloaded
    `sites` list to avoid a per-ping query. Desktops have no GPS: _soft_gate caps
    the accuracy credit at 150 m; past ±500 m the fix is low_accuracy."""
    best = None
    for s in (sites if sites is not None else db.query(HrWorkSite).all()):
        try:
            slat, slng = float(s.latitude), float(s.longitude)
        except (TypeError, ValueError):
            continue  # site has no geofence coordinates
        d = _haversine_m(plat, plng, slat, slng)
        if best is None or d < best[0]:
            best = (d, s)
    if best is None:
        return {"geo_status": "no_location", "work_site_id": "", "work_site_name": "", "distance_m": 0}
    d, site = best
    radius = max(25, int(site.radius_m or 150))
    base = {"work_site_id": site.id, "work_site_name": site.name or "", "distance_m": int(round(d))}
    return _soft_gate(d, radius, accuracy_m, base)


# A segment whose In punch was judged anywhere but AT a site carries the
# nearest site only as a reviewer hint - billing it there put Jeremy's PBK
# hours on RJK DRK Residence, 73 km away (Sep 30).
_OFF_SITE_LABEL = {"out_of_fence": "Out of Location", "low_accuracy": "Approx. Location",
                   "no_site": "No Site Mapped", "no_location": "No Location",
                   "location_off": "Location Off"}


def _seg_site(seg: dict) -> tuple:
    """(site id, site name) a timecard segment is billed to; ("", label) when
    the In punch was not at any site."""
    geo = (seg.get("geo") or "").strip()
    if geo in _OFF_SITE_LABEL:
        return "", _OFF_SITE_LABEL[geo]
    return (seg.get("workSiteId") or "").strip(), (seg.get("workSite") or "").strip()


def _unconfirmed_auto_out(p) -> bool:
    """An end-of-day AUTO clock-out (timeclock_watch, Neil Aug 24) that no human
    has confirmed yet. Such a punch closes the punch STATE (the person shows
    clocked out, next morning pairs cleanly) but its segment must pay ZERO and
    block sign-off - the industry rule that a system-generated punch is an
    exception, never silently paid. Confirmation = the TIME itself was humanly
    set: a manager adjusted `at` (adjust_punch freezes original_at exactly once,
    only when a new time is provided - auto punches are born with it empty), or
    an employee's proposed time was approved. adjusted_by alone must NOT count:
    it is stamped by every kind of edit (note, category, work site, void/
    restore), and a note-only touch releasing the hold would pay the full
    in -> 11:59 PM phantom span (adversarial review, Aug 25)."""
    return (p.kind == "out" and p.source == "auto_eod"
            and not p.original_at and (p.edit_status or "") != "approved")


def _allowed_kinds(last_kind: Optional[str]) -> list:
    """The intelligent-clock state machine (shared with the client)."""
    if last_kind in (None, "out"):
        return ["in"]
    if last_kind in ("in", "break_end"):
        return ["out", "break_start"]
    return ["break_end", "out"]  # on break - punching out implicitly ends it


def _stale_open_shift(last) -> bool:
    """A shift left open (last punch is a clock-in or a break) for longer than
    the 16-hour pairing guard can no longer be closed by pressing Clock Out:
    the timesheet already shows it as Missing, and a clock-out now would land
    a stray punch that blocks the employee's own Missed Punch request (Visesh,
    Sep 8 - his Monday shift got a Tuesday-night clock-out and the fix request
    could not be approved). Treat such a shift as closed: the next valid
    action is a fresh clock-in, and the real clock-out comes in through a
    punch-fix request, which then slots in cleanly between the two."""
    if not last or last.kind == "out":
        return False
    t = _parse_iso(last.at)
    if not t:
        return False
    t = t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - t).total_seconds() > _MAX_SHIFT_MIN * 60


def _effective_last_kind(last) -> Optional[str]:
    return "out" if _stale_open_shift(last) else (last.kind if last else None)


def _is_stray_out(db: Session, punch) -> bool:
    """A clock-out sitting more than the 16-hour pairing guard after the
    punch before it - the leftover of pressing Clock Out the next day for a
    shift that was never closed. The timesheet already treats it as unpaired
    (that shift shows Missing), so it carries no worked time; it only blocks
    the employee's punch-fix request. 47 of these existed on Sep 8 2026."""
    if not punch or punch.kind != "out":
        return False
    prev = (db.query(TimePunch)
            .filter(TimePunch.employee_email == punch.employee_email, TimePunch.voided == 0,
                    TimePunch.at < punch.at).order_by(TimePunch.at.desc()).first())
    if not prev or prev.kind == "out":
        return False
    a, b = _parse_iso(prev.at), _parse_iso(punch.at)
    if not a or not b:
        return False
    return (b - a).total_seconds() > _MAX_SHIFT_MIN * 60


def _fix_of(p) -> tuple:
    """(id, words) of the break change this punch's proposed time is part of,
    while it waits - a decided one says nothing about the next edit."""
    if (p.edit_status or "") != "pending":
        return "", ""
    return getattr(p, "fix_id", "") or "", getattr(p, "fix_text", "") or ""


def _serialize(p: TimePunch, geo: dict = None) -> dict:
    """`geo` = this punch's live verdict (_live_geo), when the caller has one."""
    out = {
        "id": p.id, "email": p.employee_email, "kind": p.kind, "at": p.at,
        "originalAt": p.original_at or "", "localDate": p.local_date,
        "tzOffsetMin": p.tz_offset_min or 0,
        "lat": p.lat or "", "lng": p.lng or "", "accuracyM": p.accuracy_m or 0,
        "geoStatus": p.geo_status, "workSiteId": p.work_site_id or "",
        "workSiteName": p.work_site_name or "", "distanceM": p.distance_m or 0,
        "source": p.source, "note": p.note or "",
        "adjustedBy": p.adjusted_by or "", "adjustedAt": p.adjusted_at or "",
        "adjustNote": p.adjust_note or "", "voided": bool(p.voided),
        "createdBy": p.created_by or "", "createdAt": p.created_at,
        # Employee self-edit awaiting approval. pendingAt is the PROPOSED time; `at`
        # (above) is still the pay-effective time until the edit is approved.
        "pendingAt": p.pending_at or "", "editStatus": p.edit_status or "",
        "fixId": _fix_of(p)[0], "fixText": _fix_of(p)[1],
        "editReason": p.edit_reason or "", "editedBy": p.edited_by or "",
        "editedAt": p.edited_at or "", "editReviewedBy": p.edit_reviewed_by or "",
    }
    if geo:
        out.update({"geoStatus": geo["geo_status"], "workSiteId": geo.get("work_site_id") or "",
                    "workSiteName": geo.get("work_site_name") or "", "distanceM": int(geo.get("distance_m") or 0)})
    return out


# A READ-ONLY roster pass over a date range (Accounting > Compensation, Oct 23
# 2026) prices one card per person per month. preload_range() reads the
# range's punches, finalizations, idle frames and pending punch requests in
# four queries and parks them on the session; the per-card readers below
# answer from it when the asked range lies inside, and from the database
# otherwise - same rows, same order, same pay. Always paired with
# clear_range_preload() in a finally (ca_breaks.preload's pattern).
_RANGE_PRELOAD = "timeclock_range_preload"


def preload_range(db: Session, start: str, end: str) -> None:
    if start:   # and the evening before: a card reads the shift that ran past midnight into it (_period_punches)
        start = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
    pre = {"start": start, "end": end, "punches": {}, "finals": {}, "idle": {}, "requests": {}}
    for p in (db.query(TimePunch).filter(TimePunch.voided == 0, TimePunch.local_date >= start,
                                         TimePunch.local_date <= end).order_by(TimePunch.at).all()):
        pre["punches"].setdefault(p.employee_email, []).append(p)
    for a in (db.query(TimeApproval).filter(TimeApproval.revoked == 0, TimeApproval.kind == "final",
                                            TimeApproval.period_start <= end, TimeApproval.period_end >= start).all()):
        pre["finals"].setdefault(a.employee_email, []).append(a)
    for em, ld in (db.query(TimeScreenshot.employee_email, TimeScreenshot.local_date)
                   .filter(TimeScreenshot.local_date >= start, TimeScreenshot.local_date <= end,
                           TimeScreenshot.idle_sec >= 240).all()):
        pre["idle"].setdefault(em, []).append(ld or "")
    for r in (db.query(PunchRequest).filter(PunchRequest.status == "pending", PunchRequest.local_date >= start,
                                            PunchRequest.local_date <= end).order_by(PunchRequest.at.asc()).all()):
        pre["requests"].setdefault(r.employee_email, []).append(r)
    db.info[_RANGE_PRELOAD] = pre


def clear_range_preload(db: Session) -> None:
    db.info.pop(_RANGE_PRELOAD, None)


def _range_pre(db: Session, start: str, end: str):
    pre = db.info.get(_RANGE_PRELOAD) if hasattr(db, "info") else None
    if pre is not None and start and end and pre["start"] <= start and end <= pre["end"]:
        return pre
    return None


def _idle_frame_count(db: Session, em: str, start: str, end: str) -> int:
    pre = _range_pre(db, start, end)
    if pre is not None:
        return sum(1 for ld in pre["idle"].get(em, ()) if start <= ld <= end)
    return (db.query(TimeScreenshot)
            .filter(TimeScreenshot.employee_email == em,
                    TimeScreenshot.local_date >= start, TimeScreenshot.local_date <= end,
                    TimeScreenshot.idle_sec >= 240).count())


def _pending_punch_requests(db: Session, em: str, start: str, end: str) -> list:
    pre = _range_pre(db, start, end)
    if pre is not None:
        return [r for r in pre["requests"].get(em, ()) if start <= (r.local_date or "") <= end]
    return (db.query(PunchRequest)
            .filter(PunchRequest.employee_email == em, PunchRequest.status == "pending",
                    PunchRequest.local_date >= start, PunchRequest.local_date <= end)
            .order_by(PunchRequest.at.asc()).all())


def _live_punches(db: Session, email: str, start: str = "", end: str = ""):
    pre = _range_pre(db, start, end)
    if pre is not None:
        return [p for p in pre["punches"].get(email, ()) if start <= (p.local_date or "") <= end]
    q = db.query(TimePunch).filter(TimePunch.employee_email == email, TimePunch.voided == 0)
    if start:
        q = q.filter(TimePunch.local_date >= start)
    if end:
        q = q.filter(TimePunch.local_date <= end)
    return q.order_by(TimePunch.at).all()


def _own_punches(punches: list, start: str, end: str) -> list:
    """The punches whose hours belong to [start, end], from a run that also
    holds the day before and the day after. A shift's hours are on the day it
    STARTED, so a clock-out or break after midnight goes with its clock-in:
    the 2:30 AM clock-out of a 11/30 evening shift is November's, never a
    clock-out with no clock-in on December 1 (12/31/2026 - it blocked every
    India Time Sheet whose month opened that way). A clock-out more than the
    16-hour guard after the clock-in is nobody's: it stays on its own date."""
    out, opened = [], None
    for p in punches:
        day = p.local_date or ""
        if p.kind == "in":
            opened = p
        elif opened is not None:
            a, b = _parse_iso(opened.at), _parse_iso(p.at)
            if a and b and (b - a).total_seconds() <= _MAX_SHIFT_MIN * 60:
                day = opened.local_date or ""
            if p.kind == "out":
                opened = None
        if start <= day and (not end or day <= end):
            out.append(p)
    return out


def _day_around(start: str, end: str) -> tuple:
    """(the day before `start`, the day after `end`) - what _own_punches needs read."""
    return ((date.fromisoformat(start) - timedelta(days=1)).isoformat() if start else start,
            (date.fromisoformat(end) + timedelta(days=1)).isoformat() if end else end)


def _period_punches(db: Session, email: str, start: str, end: str) -> list:
    """One person's live punches that make up [start, end] (_own_punches)."""
    return _own_punches(_live_punches(db, email, *_day_around(start, end)), start, end)


def _day_summaries(punches: list, round_min: int = 0, break_cfg: dict = None, geo: dict = None) -> dict:
    """local_date -> {workedMin, breakMin, paidBreakMin, firstIn, lastOut, flags, punches}.
    When round_min>0 each punch is rounded to the nearest round_min minutes before
    the worked-minute math, so approve / finalize / timesheet totals match the
    rounded PAY engine (_compute_timecard) - the number attested and approved is
    the number paid. Pass 0 for exact minutes. Pairs across the FULL sequence (not
    per calendar day) so an overnight shift - in one night, out the next morning -
    counts as one segment on the day it STARTED. Unclosed pairs are flagged.
    `break_cfg` (from _break_cfg_for) drives the long_break / missing_break_end
    flags and the paid rest-break credit - MUST match _compute_timecard's config
    or the attested number diverges from the paid one."""
    cfg = break_cfg or dict(_BREAKPOLICY_DEFAULT)
    long_min = cfg.get("longBreakMin") or 75
    by_day = {}
    for p in punches:
        by_day.setdefault(p.local_date, []).append(p)

    worked = {}   # in-day -> raw minutes
    brk    = {}   # in-day -> break minutes
    brkwins = {}  # in-day -> [{min, implicit}] break windows of CLOSED segments
    flags  = {}   # local_date -> set (per-punch flags on their own day)
    first_in = {} # local_date -> first in `at`
    last_out = {} # local_date -> last out `at`

    def flag(d, f):
        flags.setdefault(d, set()).add(f)

    open_in = open_in_date = open_break = None
    open_brk = 0.0
    seg_wins = []   # break windows of the OPEN segment (merged only if it closes cleanly)
    for p in punches:  # already ordered by `at`
        t = _parse_iso(p.at)
        if t is None:
            continue
        if round_min:
            t = _round_punch(t, round_min)
        d = p.local_date
        # geo = live verdicts (_live_geo) when the caller judged the punches.
        if ((geo or {}).get(p.id) or {}).get("geo_status", p.geo_status) == "out_of_fence":
            flag(d, "out_of_fence")
        if p.source in MANUAL_SOURCES:
            flag(d, "manual")
        if p.adjusted_by:
            flag(d, "adjusted")
        if p.edit_status == "pending":
            flag(d, "edit_pending")
        if p.kind == "in":
            if open_in is not None:
                flag(open_in_date, "missing_out")   # prior shift never closed
            open_in, open_in_date, open_break, open_brk = t, d, None, 0.0
            seg_wins = []
            if d not in first_in:
                first_in[d] = p.at
        elif p.kind == "out":
            if open_break is not None:              # punching out while on break ends it
                bm = (t - open_break).total_seconds() / 60
                open_brk += bm
                # The break was never ended by its own punch - the day's clock-out
                # closed it. A short one is a person stepping straight out; a LONG
                # one is a forgotten break end that silently turned hours of the
                # day into unpaid break (Charmi, Aug 21: the invisible 4h "break").
                seg_wins.append({"min": int(round(bm)), "implicit": True})
                if bm > long_min and open_in_date:
                    flag(open_in_date, "missing_break_end")
                open_break = None
            if open_in is None:
                flag(d, "out_without_in")
            else:
                # An unconfirmed END-OF-DAY AUTO clock-out closes the state but
                # must never pay: hold the day like a missing punch (0 worked,
                # blocks sign-off) until a human confirms the real end time.
                if _unconfirmed_auto_out(p):
                    flag(open_in_date, "missing_out")
                    flag(open_in_date, "auto_clock_out")
                    open_in = None
                    open_brk = 0.0
                    seg_wins = []
                    last_out[d] = p.at
                    continue
                span = (t - open_in).total_seconds()
                # Forgotten clock-out: an in that only meets an out a full max-shift
                # later is a missed punch, not real time. Do NOT count the bridged
                # span (mirrors _compute_timecard) - else approve/finalize would lock
                # in a phantom 25h/71h total. Flag the in as missing-out, drop this
                # out as an orphan.
                if span > _MAX_SHIFT_MIN * 60:
                    flag(open_in_date, "missing_out")
                    open_in = None
                    open_brk = 0.0
                    seg_wins = []
                    last_out[d] = p.at
                    continue
                # A closed pair spanning 12+ hours is almost always a forgotten
                # punch-out (Jul 27: a Sat 02:31 in / Mon 20:59 out landed 66h on
                # Saturday). Flag it so the timesheet and approver see it loudly.
                if span >= 12 * 3600:
                    flag(open_in_date, "unusually_long")
                worked[open_in_date] = worked.get(open_in_date, 0.0) + span / 60
                brk[open_in_date] = brk.get(open_in_date, 0.0) + open_brk
                brkwins.setdefault(open_in_date, []).extend(seg_wins)
                seg_wins = []
                open_in = None
            last_out[d] = p.at
        elif p.kind == "break_start":
            if open_break is None and open_in is not None:
                open_break = t
        elif p.kind == "break_end":
            if open_break is not None:
                bm = (t - open_break).total_seconds() / 60
                open_brk += bm
                seg_wins.append({"min": int(round(bm)), "implicit": False})
                if bm > long_min and open_in_date:
                    flag(open_in_date, "long_break")
                open_break = None
    # The still-open shift's breaks are reported in breakMin but NOT taken off
    # the day's worked time (Oct 14): that shift has no worked minutes yet
    # (it counts once it closes), so subtracting its breaks shrank the day's
    # CLOSED segments - a 1h morning shift plus an open one with a 30m break
    # read 30m. _compute_timecard records the open segment as 0 worked with
    # its own break and never touches the others; this now matches it.
    open_brk_by_day = {}
    if open_in is not None:
        flag(open_in_date, "missing_out")
        open_brk_by_day[open_in_date] = open_brk

    out = {}
    for d, plist in by_day.items():
        w = worked.get(d, 0.0)
        b = brk.get(d, 0.0)
        # CA paid rest breaks: credited minutes stay on the clock (not deducted).
        # Basis = the day's pre-credit worked time, matching _compute_timecard.
        paid = _paid_break_credit(brkwins.get(d, []), int(round(max(0.0, w - b))), cfg)
        out[d] = {
            "workedMin": int(round(max(0.0, w - b))) + paid,
            "breakMin": int(round(b + open_brk_by_day.get(d, 0.0))),
            "paidBreakMin": paid,
            "firstIn": first_in.get(d, ""), "lastOut": last_out.get(d, ""),
            "flags": sorted(flags.get(d, set())),
            "punches": [_serialize(p, (geo or {}).get(p.id)) for p in plist],
        }
    return out


# ── Employee endpoints ────────────────────────────────────────────────────────

class PunchIn(BaseModel):
    kind: str
    lat: Optional[str] = ""
    lng: Optional[str] = ""
    accuracy_m: Optional[int] = 0
    tz_offset_min: Optional[int] = 0
    note: Optional[str] = ""
    # When the punch BUTTON was pressed, for punches gated behind the
    # beginning/end-of-day message (see the punch endpoint) - "" = record now.
    clicked_at: Optional[str] = ""
    # Shared-PC binding: a pairing nonce the local agent has claimed with its own
    # device token (see /agent/pair). On clock-IN it binds this employee to that
    # physical PC for the shift; '' = no agent / personal device (unbound, as today).
    pair_nonce: Optional[str] = ""
    # No coordinates because the browser has location BLOCKED for Nexus (not
    # just slow): recorded as "Location Off" instead of "No Location".
    location_off: Optional[bool] = False
    # Construction Round Three item 3 (11/11/2026): the cost code picked at
    # punch-in and the job it was picked for. construction_labor's hook keeps
    # it only on an IN punch stamped to that job with that code on its list -
    # never refuses the punch.
    cost_code: Optional[str] = ""
    cost_code_job: Optional[str] = ""


@router.get("/status")
def my_status(tz_offset_min: int = 0, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    email = user["email"]
    last = (db.query(TimePunch)
            .filter(TimePunch.employee_email == email, TimePunch.voided == 0)
            .order_by(TimePunch.at.desc()).first())
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    week_start = (datetime.now(timezone.utc) - timedelta(days=7)).strftime("%Y-%m-%d")
    summaries = _day_summaries(_live_punches(db, email, start=week_start),
                               break_cfg=_break_cfg_for(db, email))
    sites = [{"id": s.id, "name": s.name} for s in company_sites(db, _company_of(db, email))
             if (s.latitude or "").strip() and (s.longitude or "").strip()]
    # Beginning-of-day message is required before the first punch-in of the day:
    # true only until either the BOD is posted or an in-punch already exists today.
    # "Today" is the WORKDAY - inside a shift that started yesterday evening it
    # is still yesterday (shift_day.py), or a night shift is asked for a second
    # BOD after midnight.
    local_today = _shift_day(db, email, _now_iso(), tz_offset_min)
    has_bod = (db.query(TimeBod)
               .filter(TimeBod.employee_email == email, TimeBod.kind == "bod",
                       TimeBod.local_date == local_today).first())
    has_in = (db.query(TimePunch)
              .filter(TimePunch.employee_email == email, TimePunch.kind == "in",
                      TimePunch.local_date == local_today, TimePunch.voided == 0).first())
    pol = _get_policy(db, _company_of(db, email))
    _rr = db.query(PayrollRate).filter(PayrollRate.employee_email == email).first()
    _exempt = exempt_flags(db, email)   # the three exemptions in one pass
    _bod_ex = _exempt["bod_exempt"]
    # End-of-day message owed before the clock-out: a shift is open and no EOD
    # was posted for its day (Oct 16: every surface gates on this, and POST
    # /punch refuses an "out" without it for non-exempt roles).
    _open = bool(last) and last.kind != "out" and not _stale_open_shift(last)
    has_eod = (db.query(TimeBod)
               .filter(TimeBod.employee_email == email, TimeBod.kind == "eod",
                       TimeBod.local_date == local_today).first()) if _open else None
    # Today's expected shift (Neil, 11/02/2026: the clock's shift track) from
    # the ONE rule, shift_expect - a published placement, else the usual-hours
    # preset on its working days; a weather-cancelled day or no schedule is
    # None, and the client draws no track. today_shift.lookup caches it per
    # person and workday for a minute (this route is polled every 20-25 s)
    # and reads it in a savepoint; the early clock-in hint below shares its
    # expected_start. A hint only: a failure leaves it null.
    _exp_dd = None
    _exp = None
    _today = {"shifts": [], "shift": None}
    try:
        import today_shift
        _exp_dd = date.fromisoformat(local_today)
        _today = today_shift.lookup(db, email, _exp_dd)
        _exp = _today.get("exp")
    except Exception as e:   # a hint only - never fail the clock for it
        print(f"[timeclock] today's shift skipped for {email}: {e}")
    # Early clock-in confirm (Neil, Teams 11/02/2026): clocking in more than
    # earlyPunchAlertMin minutes (default 10) before today's expected start
    # makes the client ask "clock in anyway?" before it sends the punch. The
    # server never blocks an early punch - early_punch.py quietly tells the
    # manager once it lands. Only before the first clock-in of the workday;
    # no expected start (no shift, no preset, weather-cancelled) = no ask.
    early_warning = None
    if has_in is None and _exp_dd is not None:
        try:
            import early_punch
            import shift_expect
            from routers.shift_requests import settings_for
            _thr = int(settings_for(db, email).get(early_punch.SETTING, 0) or 0)
            if _thr > 0:
                _dd = _exp_dd
                _start = shift_expect.start_utc(_dd, _exp)
                if _start is not None:
                    early_warning = {"shiftStartUtc": _start.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                     "shiftStart": _exp.get("start") or "",
                                     "warnBeforeMin": _thr}
        except Exception as e:   # a hint only - never fail the clock for it
            print(f"[early_punch] status hint skipped for {email}: {e}")
    # An approved Time Sheet still waiting on this person's signature: the
    # client asks "Sign it now?" AFTER a clock-in lands - never before, never
    # a blocked punch (timesheet_due.unsigned; Pranshu, 12/01/2026).
    sign_wait = None
    try:
        import timesheet_due
        _sw = timesheet_due.sign_waiting(db, email)
        if _sw:
            sign_wait = {"label": _sw["label"], "approver": _sw["approver"], "days": _sw["days"],
                         "start": _sw["start"], "payType": _sw["payType"]}
    except Exception as e:   # a hint only - never fail the clock for it
        print(f"[timeclock] sign hint skipped for {email}: {e}")
    return {
        "lastPunch": _serialize(last) if last else None,
        "eodRequired": _open and has_eod is None and not _bod_ex,
        "allowed": _allowed_kinds(_effective_last_kind(last)),
        # The open shift is too old to close by punching - it shows as Missing
        # and needs a punch-fix request; the UI offers Clock In instead.
        "staleOpenShift": bool(_stale_open_shift(last)),
        "staleOpenSince": (last.at if _stale_open_shift(last) else None),
        "days": summaries,
        "todayUtc": today,
        "nowUtc": _now_iso(),          # a device whose clock is off still recognizes its own punch (punchQueue.js)
        "geofencedSites": sites,
        # Require Location to Punch (Oct 19 2026): the clients block a punch
        # with no location up front instead of letting the server refuse it.
        # Location Trail While Clocked In (Oct 20 2026): the web app's ping
        # hook runs only when this is true (lib/useLocationTrail.js).
        "locationTrail": _location_trail_on(db, email),
        "bodRequired": (has_bod is None and has_in is None) and not _bod_ex,
        # {shiftStartUtc, shiftStart, warnBeforeMin} before the first clock-in
        # of a day with an expected start, else null (see above).
        "earlyWarning": early_warning,
        # {label, approver, days, start, payType} or null (see above).
        "signWaiting": sign_wait,
        # Today's expected shift for the clock's shift track (start -> end,
        # orange while clocked in): {start, end (HH:MM in the shift's zone),
        # startUtc, endUtc, source: scheduled | preset, date (its work date)},
        # or null when nothing is expected (see above). todayShifts: every
        # shift around the workday (a split shift's placements, yesterday's
        # overnight one, a midnight one about to start) - the browser picks
        # the one to draw as time moves; todayShift is that pick right now.
        "todayShift": _today.get("shift"),
        "todayShifts": _today.get("shifts") or [],
        # Role-flagged people skip EVERY message prompt (BOD, EOD, break start/
        # end) - punches go straight through (Neil, Aug 25).
        "bodExempt": _bod_ex,
        # Schedule Punch Out (private): null for everyone but its three people.
        "scheduledOut": scheduled_punch_out.status_for(db, user),
        # Salaried/exempt people (Charmi, Aug 21): the client hides the punch
        # card and every "hours this week" surface. Set on the person's role in
        # Settings > Access (Visesh, Oct 2).
        "timeTrackingExempt": _exempt["time_tracking_exempt"],
        # US hourly staff never see the 60-minute break countdown (Neil, Aug 24:
        # the allowance framing was an India assumption and reads as an
        # entitlement that invites overtime). India keeps it: 'none' OT rule OR
        # fixed salary (the fixed pay model is the India one, and its timecard
        # already speaks the 60-min allowance). No rate row = CA = no countdown.
        "breakCountdown": (((getattr(_rr, "overtime_rule", None) or "ca") == "none")
                           or ((getattr(_rr, "pay_type", None) or "hourly") == "fixed")) if _rr else False,
        # Monitoring disclosure: the widget/agent read this to know whether to
        # capture. Exempt members (leadership) are never captured.
        "monitoring": (lambda exempt: {
            **_policy_dict(pol),
            "exempt": exempt,
            # Exempt people are not captured - force the capture flags off for them
            # so the widget offers no screen-share and clock-in isn't gated on one.
            **({"trackScreens": False, "trackWindows": False, "trackInput": False,
                "trackSites": False, "idlePromptMin": 0} if exempt else {}),
            # Daily acknowledge gate removed Jul 24 (see punch endpoint note);
            # field kept False for client compatibility.
            "consentRequired": False,
            "textVersion": _MONITORING_TEXT_VERSION,
            "text": _MONITORING_NOTICE,
            # A live desktop agent is covering this PC, so the browser can skip its
            # own screen share (no getDisplayMedia picker) - the agent captures.
            "agentActive": _agent_active_for(db, email),
        })(_exempt["monitoring_exempt"]),
    }


def _handover_shared_pc(db: Session, dev, tz_offset_min: int) -> tuple:
    """A new employee is taking over a shared PC still bound to someone who left
    without clocking out. Close that person's forgotten shift with a pay-safe,
    flagged auto clock-out (source='auto_eod' - the pay engine holds its segment
    at 0 minutes and blocks sign-off until a human confirms the real end time,
    exactly like the nightly EOD sweep, so nobody is paid for a shift they walked
    away from) and free the device. If the previous person's session is already
    closed (a stale binding), just release the device. Returns (who, when) of
    the clock-out it wrote, ("", "") for none - the caller stops that person's
    task timer once this has committed."""
    prev = (dev.active_email or "").strip()
    dev.active_email = ""
    dev.active_session_id = ""
    if not prev:
        return "", ""
    last = (db.query(TimePunch)
            .filter(TimePunch.employee_email == prev, TimePunch.voided == 0)
            .order_by(TimePunch.at.desc()).first())
    if not last or last.kind == "out":
        return "", ""   # not clocked in (stale binding) - nothing to close
    now = _now_iso()
    at = now
    _lt = _parse_iso(last.at)
    _nt = _parse_iso(now)
    if _lt and _nt and _nt <= _lt:            # keep the out strictly after the last punch
        at = (_lt + timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%S")
    db.add(TimePunch(id=str(uuid.uuid4()), employee_email=prev, kind="out", at=at,
                     local_date=_local_date(at, tz_offset_min), tz_offset_min=tz_offset_min,
                     geo_status="", source="auto_eod",
                     note="Auto clock-out - another employee started a shift on this shared PC",
                     created_by="system", created_at=now))
    return prev, at


def _stop_task_timer(db: Session, email: str, at: str) -> None:
    """The person's running task timer stops at their clock-out's own time
    (Time on Tasks, Neil, 12/07/2026) - every clock-out calls this right AFTER
    its commit (tasks.stop_timer_at_clock_out), so it never costs a punch."""
    if not email:
        return
    from routers.tasks import stop_timer_at_clock_out
    stop_timer_at_clock_out(db, email, at)


def _lock_person(db: Session, email: str) -> None:
    """Serialize one person's punch writes for this transaction (Oct 16): two
    taps, a phone and a shared PC, or a timed-out request replayed by the
    client both read the same "last punch" and both insert, leaving two
    clock-ins seconds apart and a Missing day that blocks sign-off. A
    transaction-scoped advisory lock (never a session lock - the 6543 pooler
    would hold that forever) makes the second wait for the first's commit and
    then read the row it wrote. SQLite is single-writer, so nothing to do."""
    try:
        dialect = db.get_bind().dialect.name
    except Exception:
        dialect = ""
    if dialect == "postgresql":
        db.execute(_sa_text("select pg_advisory_xact_lock(hashtext(:k))"),
                   {"k": f"punch:{(email or '').lower()}"})


def _lock_time_sheet(db: Session, email: str) -> None:
    """Call FIRST in a route that changes someone's hours or signs them off,
    before reading the rows it judges: two such changes wait for each other,
    so an edit never lands on a period finalized a moment after its check.
    One order everywhere - the person, then their envelope out for signature,
    then the review, request and punch rows. Nexus Sign's own callbacks hold
    the envelope and never ask for the person, so the two cannot deadlock."""
    _lock_person(db, email)
    try:
        if db.get_bind().dialect.name != "postgresql":
            return
    except Exception:   # noqa: BLE001 - a test double with no bind
        return
    from models import HrSignRequest, TimesheetReview
    ids = [i for (i,) in db.query(TimesheetReview.sign_request_id).filter(
        TimesheetReview.employee_email == (email or "").lower(), TimesheetReview.status == "signing").all() if i]
    if ids:
        db.query(HrSignRequest.id).filter(HrSignRequest.id.in_(sorted(ids))).order_by(HrSignRequest.id).with_for_update().all()


def _time_days(db: Session, email: str, at: str, local_date: str, tz_offset_min: int = 0) -> list:
    """Every day a punch at `at` touches: its own date and the day of the shift
    it falls inside (_shift_day). The 2:00 AM clock-out of a Saturday night
    shift is dated Sunday, but it is Saturday's hours - and Saturday may be
    finalized or signed (12/31/2026)."""
    return sorted({(local_date or "")[:10], _shift_day(db, email, at, tz_offset_min or 0) or ""} - {""})


def _guard_time_days(db: Session, email: str, days, actor: str, *, employee_request: bool = False) -> None:
    """The finalized check on every day first, so nothing reopens when one refuses, then the review's."""
    for d in days:
        _guard_not_finalized(db, email, d)
    for d in days:
        _guard_review(db, email, d, actor, employee_request=employee_request)


@router.post("/punch")
def punch(body: PunchIn, request: Request,
          user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if body.kind not in KINDS:
        raise HTTPException(400, f"kind must be one of {KINDS}")
    email = user["email"]
    _lock_person(db, email)
    last = (db.query(TimePunch)
            .filter(TimePunch.employee_email == email, TimePunch.voided == 0)
            .order_by(TimePunch.at.desc()).first())
    stale = _stale_open_shift(last)
    allowed = _allowed_kinds(_effective_last_kind(last))
    if body.kind not in allowed:
        if stale and body.kind in ("out", "break_start", "break_end"):
            ld = (last.local_date or "")
            when = f"{ld[5:7]}/{ld[8:10]}/{ld[0:4]}" if len(ld) == 10 else "earlier"
            _msg = (f"Your clock-in from {when} was never closed and is more than 16 hours old, "
                    f"so that shift shows as Missing. Submit a Missed Punch request with the real "
                    f"clock-out time, and clock in to start today.")
            # "message" is the key api.js turns into the toast (Oct 16: the
            # instruction used to surface as a bare "API error 409"); "text"
            # stays for older clients.
            raise HTTPException(409, {"code": "stale_open_shift", "message": _msg, "text": _msg})
        raise HTTPException(409, f"Can't punch '{body.kind}' right now - allowed: {', '.join(allowed)}")
    if body.kind == "out":
        # A held punch out (scheduled_punch_out.py) is cancelled first, never raced.
        _held = scheduled_punch_out.held(db, email)
        if _held:
            _t = _parse_iso(_held.scheduled_out) - timedelta(minutes=body.tz_offset_min or 0)
            _m = (f"Your punch out is scheduled for {_t.strftime('%I:%M %p').lstrip('0')} on "
                  f"{_t.strftime('%m/%d/%Y')}. Cancel it on the Time Clock page to punch out now.")
            raise HTTPException(409, {"code": "punch_out_scheduled", "message": _m})
    # Beginning / End-of-day messages are POLICY, enforced here for every
    # surface (Neil, Oct 16: "enforced per policy everywhere based on roles"),
    # not only by whichever screen the person punched from. Roles flagged
    # bod_exempt skip both. The first clock-in of the workday needs a BOD on
    # record (a real post or the "already sent elsewhere" marker); the
    # clock-out needs an EOD for the shift's day. The clients post the message
    # first and punch second, so a refusal here means a client that skipped.
    if body.kind in ("in", "out") and not _is_bod_exempt(db, email):
        _day = _shift_day(db, email, _now_iso(), body.tz_offset_min or 0)
        if body.kind == "in":
            _has_bod = (db.query(TimeBod)
                        .filter(TimeBod.employee_email == email, TimeBod.kind == "bod",
                                TimeBod.local_date == _day).first())
            _has_in = (db.query(TimePunch)
                       .filter(TimePunch.employee_email == email, TimePunch.kind == "in",
                               TimePunch.local_date == _day, TimePunch.voided == 0).first())
            if _has_bod is None and _has_in is None:
                _m = "Post your Beginning of Day message before you clock in."
                raise HTTPException(409, {"code": "bod_required", "message": _m})
        else:
            _has_eod = (db.query(TimeBod)
                        .filter(TimeBod.employee_email == email, TimeBod.kind == "eod",
                                TimeBod.local_date == _day).first())
            if _has_eod is None:
                _m = "Post your End of Day message before you clock out."
                raise HTTPException(409, {"code": "eod_required", "message": _m})
    # Shared-PC: resolve the device the local agent claimed (via /agent/pair).
    # A successful pairing means THIS employee is physically at that PC's agent,
    # so if it is still bound to someone else, that person LEFT the shared PC
    # without clocking out (logged out / walked away). Don't block the next
    # person behind a 409 - hand the PC over: close the previous person's
    # forgotten shift with a pay-safe, flagged auto clock-out and free the
    # binding, so this employee can start their shift (Visesh, Aug 26).
    # A break's end pairs too (12/11/2026): someone coming back from a break at
    # another store PC moves to that PC; back at the same PC nothing changes.
    pending_bind = None
    handed_over = ("", "")
    if body.kind in ("in", "break_end") and (body.pair_nonce or "").strip():
        pending_bind = _resolve_pairing(db, body.pair_nonce.strip(), email)
        if pending_bind:
            _pairing, _dev = pending_bind
            if _dev.active_email and _dev.active_email != email:
                handed_over = _handover_shared_pc(db, _dev, body.tz_offset_min or 0)
    now = _now_iso()
    # The BOD/EOD message gate opens BEFORE the punch is sent, so the minutes
    # spent writing the day message used to fall outside the recorded time
    # (Visesh, Aug 11: that time should count - the person is already working).
    # The client stamps the moment the button was PRESSED and the punch records
    # at that stamp. Bounded hard: only backward, at most 15 minutes, and never
    # at/before the previous punch - so it can credit a form, not rewrite a day.
    at = now
    if (body.clicked_at or "").strip():
        t = _parse_iso(body.clicked_at)
        if t:
            t = t if t.tzinfo else t.replace(tzinfo=timezone.utc)
            prev_at = _parse_iso(last.at) if last else None
            if prev_at is not None and prev_at.tzinfo is None:
                prev_at = prev_at.replace(tzinfo=timezone.utc)
            delta = (datetime.now(timezone.utc) - t).total_seconds()
            if 0 <= delta <= 15 * 60 and (prev_at is None or t > prev_at):
                at = body.clicked_at.strip()[:19]
    # Jul 24: the daily acknowledge-at-clock-in gate was removed by management
    # decision - screen capture is initiated by the employee's own share action
    # (browser picker + persistent OS sharing indicator), and standing disclosure
    # lives in the signed monitoring policy, not a daily pop-up. The
    # /monitoring/consent endpoint and MonitoringConsent rows remain for the
    # historical record and in case the gate is ever reinstated.
    # Double-tap guard: an identical punch within 60s is a duplicate, not intent
    if last and last.kind == body.kind:
        prev = _parse_iso(last.at)
        if prev and (datetime.now(timezone.utc) - prev).total_seconds() < 60:
            raise HTTPException(409, "Duplicate punch - you just did that.")
    ip, ua = _client_meta(request)
    geo = (dict(_LOCATION_OFF) if body.location_off and not _has_coords(body.lat, body.lng)
           else _geofence(db, body.lat, body.lng, body.accuracy_m or 0, email=email, ip=ip))
    row = TimePunch(id=str(uuid.uuid4()), employee_email=email, kind=body.kind, at=at,
                    local_date=_local_date(at, body.tz_offset_min or 0),
                    tz_offset_min=body.tz_offset_min or 0,
                    lat=(body.lat or "").strip()[:24], lng=(body.lng or "").strip()[:24],
                    accuracy_m=max(0, int(body.accuracy_m or 0)),
                    note=(body.note or "").strip()[:300],
                    ip=ip, user_agent=ua, source="web",
                    created_by=email, created_at=now, **geo)
    if pending_bind:
        row.device_id = pending_bind[1].id   # the PC this shift (or its part) ran on
    if body.kind == "in" and (body.cost_code or "").strip():
        import construction_labor
        construction_labor.offer_cost_code(row, body.cost_code, body.cost_code_job)
    db.add(row)
    _early_punch_alert(db, row, email)
    # Soft-gate escalation (Charmi / Visesh, Sep 25): an out-of-fence punch IN
    # or OUT goes to the employee's manager as a bell notification AND an email
    # ("email manager when punches out of the geofence").
    if geo["geo_status"] == "out_of_fence" and body.kind in ("in", "out"):
        emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
        if emp and emp.manager_email:
            _notify_out_of_fence(db, emp, row, geo)
    # First punch-in → offer the Beginning-of-day message; punch-out → offer the
    # End-of-day message (each skipped automatically once recorded that day).
    first_in_today = False
    prompt_eod = False
    if body.kind == "in":
        prior_in = (db.query(TimePunch)
                    .filter(TimePunch.employee_email == email, TimePunch.kind == "in",
                            TimePunch.local_date == row.local_date,
                            TimePunch.id != row.id, TimePunch.voided == 0).first())
        bod_done = (db.query(TimeBod)
                    .filter(TimeBod.employee_email == email, TimeBod.kind == "bod",
                            TimeBod.local_date == row.local_date).first())
        first_in_today = prior_in is None and bod_done is None
    elif body.kind == "out":
        # The shift this clock-out closes (its clock-in's day) - a 2:30 AM
        # clock-out after a 6:30 PM start reports on the day the shift began.
        eod_done = (db.query(TimeBod)
                    .filter(TimeBod.employee_email == email, TimeBod.kind == "eod",
                            TimeBod.local_date == _shift_day(db, email, row.at, row.tz_offset_min or 0)).first())
        prompt_eod = eod_done is None
        close_track_session(db, email, "clock_out")  # tracking never outlives the shift
    # Shared-PC binding: claim the device on clock-IN (it now belongs to this
    # employee's session; screenshots + heartbeat attribute to them), and release
    # it on clock-OUT (freed for the next person to clock in on the same machine).
    if pending_bind:
        _pairing, _dev = pending_bind
        # One PC at a time: a break that ends at another PC frees the old one.
        for _d in db.query(AgentDevice).filter(AgentDevice.active_email == email,
                                               AgentDevice.id != _dev.id).all():
            _d.active_email = ""
            _d.active_session_id = ""
        session_id = row.id
        if body.kind == "break_end":   # the clock session stays the shift's clock-in
            _open_in = (db.query(TimePunch)
                        .filter(TimePunch.employee_email == email, TimePunch.kind == "in",
                                TimePunch.voided == 0)
                        .order_by(TimePunch.at.desc()).first())
            session_id = _open_in.id if _open_in else row.id
        _dev.active_email = email
        _dev.active_session_id = session_id
        _pairing.used = 1
    elif body.kind == "out":
        for _d in db.query(AgentDevice).filter(AgentDevice.active_email == email).all():
            _d.active_email = ""
            _d.active_session_id = ""
    if body.kind == "in":
        # A clock-in after a closed-early Time Sheet's last day worked is
        # recorded as always; HR and the manager hear once (12/16/2026).
        try:
            import timesheet_review
            timesheet_review.after_live_punch(db, email, row.local_date)
        except Exception as _ce_err:  # noqa: BLE001 - a notice never costs a punch
            print(f"[timesheet-review] closed-early notice for {email}: {_ce_err}")
    if body.kind in ("in", "out"):
        # Punch reminders (punch_reminders.py): the clock-in / clock-out
        # reminder this punch answers is settled. Never raises.
        import punch_reminders
        punch_reminders.settle_on_punch(db, email, body.kind)
    db.commit()
    _stop_task_timer(db, *handed_over)
    if body.kind == "out":
        _stop_task_timer(db, email, row.at)
    return {"punch": _serialize(row), "allowed": _allowed_kinds(body.kind),
            "firstInToday": first_in_today, "promptEod": prompt_eod,
            # A clock-in with no location raises the red Needs Attention bar
            # (Turn On / Skip, components/LocationNoticeBar.jsx). People exempt
            # from screen monitoring are exempt from it too.
            "locationAsk": (body.kind == "in" and not _has_coords(body.lat, body.lng)
                            and not _is_monitoring_exempt(db, email))}


# The clock-in a Turn On / Skip on the location bar answers: the person's
# latest live clock-in with no coordinates. Turn On places a fix on it only
# while it is fresh (a fix hours later is not where they punched); Skip
# answers it any time during the shift.
LOCATION_FIX_WINDOW = timedelta(minutes=15)


def _unlocated_clock_in(db: Session, email: str, window: timedelta):
    last = (db.query(TimePunch)
            .filter(TimePunch.employee_email == email, TimePunch.voided == 0, TimePunch.kind == "in")
            .order_by(TimePunch.at.desc()).first())
    t = _parse_iso(last.at) if last else None
    if t is None or _has_coords(last.lat, last.lng):
        return None
    t = t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    return last if datetime.now(timezone.utc) - t <= window else None


class PunchLocationIn(BaseModel):
    lat: str
    lng: str
    accuracy_m: Optional[int] = 0


@router.post("/punch-location")
def punch_location(body: PunchLocationIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Turn On: the person allowed location right after a clock-in that had
    none - the fix goes on that punch, checked against the geofence."""
    email = user["email"]
    if not _has_coords(body.lat, body.lng):
        raise HTTPException(400, "A location is required.")
    _lock_person(db, email)
    row = _unlocated_clock_in(db, email, LOCATION_FIX_WINDOW)
    if row is None:
        return {"updated": False}
    geo = _geofence(db, body.lat, body.lng, body.accuracy_m or 0, email=email, ip=row.ip or "")
    row.lat, row.lng = body.lat.strip()[:24], body.lng.strip()[:24]
    row.accuracy_m = max(0, int(body.accuracy_m or 0))
    for k, v in geo.items():
        setattr(row, k, v)
    if geo["geo_status"] == "out_of_fence":
        emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
        if emp and emp.manager_email:
            _notify_out_of_fence(db, emp, row, geo)
    db.commit()
    return {"updated": True, "punch": _serialize(row)}


@router.post("/punch-location/skip")
def punch_location_skip(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Skip: the person chose not to turn location on. The clock-in reads
    Location Off on the Time Sheet and their manager gets one notice for the
    day, so they can follow up with a call (Neil, Oct 21 2026)."""
    email = user["email"]
    if _is_monitoring_exempt(db, email):
        return {"skipped": False}
    _lock_person(db, email)
    row = _unlocated_clock_in(db, email, timedelta(hours=16))
    if row is None:
        return {"skipped": False}
    row.geo_status = "location_off"
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
    if emp and emp.manager_email:
        from notify_rollup import upsert_rollup
        who = f"{emp.first_name} {emp.last_name}".strip() or emp.work_email
        upsert_rollup(
            db, recipient=emp.manager_email, key=f"locoff:{email.lower()}:{row.local_date}",
            title=f"Location Off - {who}",
            line=f"Clocked in at {_fmt_local(row.at, row.tz_offset_min or 0)} and chose not to turn on location.",
            action=_timecard_action(db, email, row.local_date),
            company=notification_company(db, emp.manager_email))
    db.commit()
    return {"skipped": True}


class SelfPunchIn(BaseModel):
    kind: str
    at: str                      # UTC ISO - the moment the button was pressed
    tz_offset_min: Optional[int] = 0
    note: str                    # required: why the punch was late to arrive
    # Oct 19: only the offline punch queue (frontend lib/punchQueue.js) may use
    # this route. It says so, and sends when it parked the punch.
    offline_queue: bool = False
    queued_at: str = ""          # UTC ISO - when the queue parked it


# Oct 19 (time-integrity audit): /punch/manual let an employee add any punch
# up to 7 days back with no approval and no location. It exists only for the
# offline punch queue - a punch that could not reach the server, replayed
# later - so it now takes only that: a punch made at most a day ago, parked
# by the queue right when it failed. Anything else is a missed punch, and a
# missed punch goes through a punch fix request the manager approves.
OFFLINE_PUNCH_MAX_AGE = timedelta(hours=24)
# How long after the button press the queue may park it: three retries plus
# the day-message gate before the punch is sent. Generous on purpose.
OFFLINE_PARK_WINDOW = timedelta(hours=1)
# Punches that did not come from a live clock-in/out (the card flags them).
MANUAL_SOURCES = ("manual", "self_manual", "offline")


def _use_punch_request(message: str, code: str = "use_punch_request"):
    # 400, not 409: the offline queue reads a 409 as "it landed already".
    raise HTTPException(400, {"code": code, "message": message})


@router.post("/punch/manual")
def self_manual_punch(body: SelfPunchIn, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """The offline punch queue's replay of a punch the server never received,
    after the /punch clicked_at window has passed. Recorded as source=offline
    with no location, and the employee's manager and HR are told (one notice
    per person per day, growing). Not a way to add missed punches - those are
    punch fix requests (POST /punch-requests)."""
    if body.kind not in KINDS:
        raise HTTPException(400, f"kind must be one of {KINDS}")
    if not body.offline_queue:
        _use_punch_request("Missed punches go through a punch fix request: add it from your Time Sheet "
                           "and your manager approves it.")
    t = _parse_iso(body.at)
    if t is None:
        raise HTTPException(400, "at must be an ISO timestamp")
    t = t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    now_dt = datetime.now(timezone.utc)
    if t > now_dt:
        raise HTTPException(400, "A punch can't be in the future.")
    if t < now_dt - OFFLINE_PUNCH_MAX_AGE:
        _use_punch_request("This offline punch is more than 24 hours old, so it can't be added directly. "
                           "Send a punch fix request from your Time Sheet and your manager approves it.")
    q = _parse_iso(body.queued_at) if body.queued_at else None
    q = (q if q.tzinfo else q.replace(tzinfo=timezone.utc)) if q else None
    if q is None or q > now_dt + timedelta(minutes=5) or q < t - timedelta(minutes=1) \
            or q > t + OFFLINE_PARK_WINDOW:
        _use_punch_request("This punch was not recorded by the offline punch queue. Send a punch fix "
                           "request from your Time Sheet and your manager approves it.")
    if not (body.note or "").strip():
        raise HTTPException(400, "Add a short note explaining the missed punch.")
    email = user["email"]
    _lock_time_sheet(db, email)
    # The punch may have landed after all (11/17/2026, Valinda): her 11/05
    # clock-out committed on the web but the answer never reached the phone,
    # so the queue kept it and replayed it the next afternoon - a clock-out
    # was allowed again by then - and the time sheet showed it twice. The same
    # punch at the same minute is already on the card: 409, which the queue
    # reads as "it landed" and drops (lib/punchQueue.js).
    from types import SimpleNamespace
    if _same_live_punch(db, SimpleNamespace(employee_email=email, punch_kind=body.kind, at=body.at)) is not None:
        raise HTTPException(409, "That punch is already on your time sheet.")
    local_date = _local_date(body.at, body.tz_offset_min or 0)
    try:
        _guard_time_days(db, email, _time_days(db, email, body.at, local_date, body.tz_offset_min or 0), email)
        _guard_punch_order(db, email, kind=body.kind, at=body.at, local_date=local_date)
    except HTTPException as refused:
        _ask_for_offline_punch(db, email, body, local_date, str(refused.detail))
    now = _now_iso()
    row = TimePunch(id=str(uuid.uuid4()), employee_email=email, kind=body.kind,
                    at=body.at[:19], local_date=local_date,
                    tz_offset_min=body.tz_offset_min or 0, geo_status="no_location",
                    note=body.note.strip()[:300], source="offline",
                    created_by=email, created_at=now)
    db.add(row)
    _early_punch_alert(db, row, email)
    _notify_offline_punch(db, row)
    db.commit()
    if row.kind == "out":
        _stop_task_timer(db, email, row.at)
    return _serialize(row)


def _ask_for_offline_punch(db: Session, email: str, body: SelfPunchIn, local_date: str, why: str) -> None:
    """A punch pressed offline that the Time Sheet will not take now (it is
    with the manager, finalized, or out of order) is never lost: the phone has
    already let go of it, so it becomes a punch fix request and the answer
    says so. Always raises - the punch itself is not on the card."""
    req = PunchRequest(id=str(uuid.uuid4()), employee_email=email, employee_name=_display_name(db, email),
                       action="add", punch_kind=body.kind, at=body.at[:19], local_date=local_date,
                       tz_offset_min=body.tz_offset_min or 0, target_punch_id="",
                       reason=f"Recorded offline and could not be added: {why}"[:500], status="pending",
                       created_at=_now_iso(), category="")
    t, d = _punch_when(req)
    if not _pr_dupes(db, req, lock=False):
        db.add(req)
        _notify_approvers(db, employee_email=email, title="Time Sheet Fix Requested",
                          body=f"{req.employee_name}'s {_kind_label(req.punch_kind)} at {t} on {d} was recorded offline and "
                               f"could not go on the time sheet.\nReason: {why}", ref_id=req.id,
                          action={**_timecard_action(db, email, local_date), "sub": "hr-time-requests", "punchRequestId": req.id})
        db.commit()
    _use_punch_request(f"Your {_kind_label(req.punch_kind)} at {t} on {d} was saved offline but could not be added to your "
                       "Time Sheet, so it was sent to your manager as a punch fix request.", "sent_as_request")


def _early_punch_alert(db: Session, row, email: str) -> None:
    """Early punch alert (Neil, 11/02/2026, early_punch.py): a clock-in well
    before the expected start tells the manager. Called by every punch
    writer right after the row is added; the punch is ALWAYS recorded -
    nothing here may raise out of the route."""
    if (getattr(row, "kind", "") or "") != "in":
        return
    try:
        import early_punch
        db.flush()
        emp = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == (email or "").lower()).first()
        early_punch.check(db, row, emp)
    except Exception as e:   # noqa: BLE001 - an alert never blocks a punch
        print(f"[early_punch] alert skipped for {email}: {e}")


def _notify_offline_punch(db: Session, row) -> None:
    """Tell the employee's manager and HR contact (else the Global Admins) that
    a punch arrived late from the offline queue, with no location. ONE notice
    per person per day, growing with each punch (notify_rollup) - never one
    per punch."""
    from notify_rollup import upsert_rollup
    em = (row.employee_email or "").strip().lower()
    t, d = _punch_when(row)
    name = _display_name(db, em)
    line = f"{name}'s {_kind_label(row.kind)} at {t} on {d} was recorded offline and synced later (no location)."
    action = _timecard_action(db, em, row.local_date)
    company = notification_company(db, em, em)
    for recipient in _team_alert_recipients(db, em, em, owners_as_fallback=True):
        upsert_rollup(db, recipient=recipient, key=f"tc-offline:{em}:{row.local_date or ''}",
                      title=f"Offline Punch Recorded - {name}", line=line, action=action,
                      company=company, requested_by=em)


@router.get("/me")
def my_timesheet(start: str = "", end: str = "",
                 user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _mine = _period_punches(db, user["email"], start, end)
    return {"days": _inside(_day_summaries(_mine, _round_min(db, user["email"]), break_cfg=_break_cfg_for(db, user["email"]),
                                           geo=_live_geo(db, user["email"], _mine)), start, end),
            # My HR hides its hours widgets for salaried/exempt people (Charmi, Aug 21)
            "timeTrackingExempt": is_time_tracking_exempt(db, user["email"])}


# ── Manager / HR endpoints ────────────────────────────────────────────────────

def _not_here_yet(emp, end: str) -> bool:
    """Someone who has left and only started after `end`: not a row on a pay
    period from before their time (SwipeClock history, 12/01/2026 - past
    people from 2015 on would otherwise stand on every period back to 2015)."""
    start = (emp.start_date or "")[:10]
    return (emp.status or "active") in ("inactive", "offboarded") and bool(start and end) and start > end


def _left_before(emp, start: str) -> bool:
    """An inactive / offboarded person whose leaving took effect before `start`
    - off the payroll roster for that period (Neil, Oct 22). One who left
    during or after it stays for their last pay, and anyone with punches in
    the period shows regardless (_team_rows adds punchers)."""
    if (emp.status or "active") not in ("inactive", "offboarded"):
        return False
    for e in emp.status_log or []:   # newest first
        if isinstance(e, dict) and e.get("to") == emp.status:
            left = (e.get("effectiveDate") or e.get("at") or "")[:10]
            return bool(left) and left < (start or "")
    return True   # no dated record of leaving: left long ago


def _inside(days: dict, start: str, end: str) -> dict:
    """Day summaries of the period alone: an overnight shift's clock-out is
    dated the next day, which is not a day of this period."""
    return {d: v for d, v in days.items() if (not start or d >= start) and (not end or d <= end)}


def _team_rows(db: Session, start: str, end: str, only_emails=None, include_fixed: bool = False) -> list:
    # Round and credit breaks like the pay engine so review == paid - each
    # person by their own company's rules (Oct 23), read once per company.
    _rules_by_co = {}

    def _rules_of(co: str):
        if co not in _rules_by_co:
            _r = _rounding_cfg(db, co)
            _rules_by_co[co] = (_r["nearestMin"] if _r["enabled"] else 0, _breakpolicy_cfg(db, co))
        return _rules_by_co[co]
    q = db.query(TimePunch).filter(TimePunch.voided == 0)
    if only_emails is not None:
        q = q.filter(TimePunch.employee_email.in_(only_emails))
    lo, hi = _day_around(start, end)
    if lo:
        q = q.filter(TimePunch.local_date >= lo)
    if hi:
        q = q.filter(TimePunch.local_date <= hi)
    by_emp = {}
    for p in q.order_by(TimePunch.at).all():
        by_emp.setdefault(p.employee_email, []).append(p)
    by_emp = {em: own for em, own in ((em, _own_punches(ps, start, end)) for em, ps in by_emp.items()) if own}
    from models import HrEntity
    _emps = [e for e in db.query(NexusEmployee).all() if e.work_email]
    names = {e.work_email: f"{e.first_name} {e.last_name}".strip() for e in _emps}
    # Company and department ride on each row so the Payroll list can be
    # filtered by either (Neil, Oct 16).
    _ents = {x.id: x.name or "" for x in db.query(HrEntity).all()}
    depts = {e.work_email: e.department or "" for e in _emps}
    companies = {e.work_email: _ents.get(e.company or "", "") for e in _emps}
    _co_of = {(e.work_email or "").lower(): e.company or "" for e in _emps}
    # Break policy per employee (the paid rest-break credit is CA-rule only) -
    # bulk-load rules so this stays one query, not one per person.
    _rates = {r.employee_email: r for r in db.query(PayrollRate).all()}
    _rules = {em: (getattr(r, "overtime_rule", None) or "ca") for em, r in _rates.items()}
    _tt_exempt = time_tracking_exempt_emails(db)
    _geo_pre = _geo_preload(db, _emps)

    # Show EVERY hourly employee in scope, not only those who happen to have
    # punches this period (Charmi, Aug 25 - "I don't even see Vicky; when I run
    # payroll how do I get everyone's hours?"). Without this, a person with a
    # clean period or who never clocked in simply vanishes from the timesheet,
    # the sidebar, and search. No-punch people get a zero row (days={}), which
    # renders as N.A. Salaried leadership exempt from time tracking, and fixed
    # (non-hourly) pay types, stay out - they are not on the hourly timesheet.
    def _in_roster(em: str) -> bool:
        r = _rates.get(em)
        # Exempt from time tracking (set on the role) = off the clock entirely;
        # always excluded.
        if (em or "").lower() in _tt_exempt:
            return False
        # Fixed-salary people live on the MONTHLY salaried view, so the hourly
        # roster normally leaves them out. The TEAM list passes include_fixed=True
        # so payroll sees EVERY person (hourly + salaried) consistently, instead of
        # only the salaried who happened to punch this period - that inconsistency
        # is why Charmi (fixed, punches outside this period) and Sahil (fixed, no
        # punches) vanished while Neil (fixed, punched in-period) still showed
        # (Charmi, Aug 28). Exports/billable keep include_fixed=False = hourly only.
        if include_fixed:
            return True
        if r is None:
            return True   # no rate row yet = treated as hourly (default)
        return (getattr(r, "pay_type", None) or "hourly") != "fixed"

    # Only OUR STAFF (payroll_staff's rule): an internal identity, or a guest
    # on payroll. A guest with no pay rate (a family member, an advisor) or an
    # external never sits on the Time Sheet list (Charmi, 11/25/2026: a family
    # member's guest login "is external and should not be coming when we open
    # the timesheet"). Anyone who punched in the period still shows (by_emp).
    _paid = {(em or "").strip().lower() for em in _rates}

    def _staff(e) -> bool:
        kind = (getattr(e, "identity_type", "") or "").strip()
        return kind in payroll_staff.INTERNAL or (kind == "guest" and (e.work_email or "").strip().lower() in _paid)

    roster = {(e.work_email or "").lower() for e in db.query(NexusEmployee).all()
              if e.work_email and _staff(e) and _in_roster((e.work_email or "").lower()) and not _left_before(e, start)
              and not _not_here_yet(e, end)}
    if only_emails is not None:
        roster &= set(only_emails)

    # A finalized period keeps the rules it was finalized with, here as on the card (_rules_for).
    finals = {a.employee_email: a for a in db.query(TimeApproval).filter(
        TimeApproval.kind == "final", TimeApproval.revoked == 0, TimeApproval.period_start <= start,
        TimeApproval.period_end >= end).all()} if start and end else {}
    rows = []
    for email in sorted(set(by_emp) | roster):
        plist = by_emp.get(email, [])
        rmin, _bp = _rules_of(_co_of.get((email or "").lower(), ""))
        kept = _kept_rules(finals.get(email))
        if kept:
            _rd = kept.get("rounding") or {}
            rmin = (_rd.get("nearestMin") or 0) if _rd.get("enabled") else 0
            _bp = {**_bp, **(kept.get("breaks") or {})}
        days = _day_summaries(plist, rmin,
                              break_cfg={**_bp, "enabled": _bp["enabled"] and _rules.get(email, "ca") == "ca"},
                              geo=_live_geo(db, email, plist, _geo_pre)) if plist else {}
        days = _inside(days, start, end)
        rows.append({
            "email": email,
            "name": names.get(email) or email.split("@")[0].replace(".", " ").title(),
            "department": depts.get(email, ""), "company": companies.get(email, ""),
            "workedMin": sum(d["workedMin"] for d in days.values()),
            "breakMin": sum(d["breakMin"] for d in days.values()),
            "flagCount": sum(len(d["flags"]) for d in days.values()),
            # Pending employee time-edits waiting on this approver - so the team list
            # flags who needs review without the approver opening every timecard.
            "pendingEdits": sum(1 for p in plist if p.edit_status == "pending" and p.pending_at),
            # Salaried people appear on the team list too (include_fixed) - the UI
            # badges them and opens their MONTHLY timecard instead of the hourly one.
            "payType": (getattr(_rates.get(email), "pay_type", None) or "hourly") if _rates.get(email) else "hourly",
            "days": days,
        })
    return rows


@router.get("/team")
def team_timesheet(start: str = "", end: str = "",
                   user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    # include_fixed: the team list shows salaried people too, so payroll sees the
    # whole team consistently (Charmi, Aug 28), not only salaried who punched.
    rows = _team_rows(db, start, end, only_emails=_visible_emails(db, user), include_fixed=True)
    # Legacy whole-range approvals (kept for old rows) …
    approvals = {a.employee_email: a for a in db.query(TimeApproval)
                 .filter(TimeApproval.period_start == start, TimeApproval.period_end == end,
                         TimeApproval.revoked == 0,
                         # Never HR's finalization or the employee's signature: those are not
                         # the manager's to take back (revoke_approval).
                         func.coalesce(TimeApproval.kind, "manager") == "manager").all()}
    # … plus per-DAY approvals (period_start == period_end). An approval goes
    # STALE the moment any punch on that day is added or adjusted after it -
    # a signed-off day must never silently change underneath the signature.
    day_apps = (db.query(TimeApproval)
                .filter(TimeApproval.revoked == 0,
                        func.coalesce(TimeApproval.kind, "manager") == "manager",
                        TimeApproval.period_start == TimeApproval.period_end,
                        TimeApproval.period_start >= (start or "0"),
                        TimeApproval.period_end <= (end or "9")).all())
    last_change: dict = {}
    # Voided ones too: taking a punch off changes the hours as much as adding one.
    pq = db.query(TimePunch.employee_email, TimePunch.local_date, TimePunch.created_at, TimePunch.adjusted_at)
    if start:
        pq = pq.filter(TimePunch.local_date >= start)
    if end:
        pq = pq.filter(TimePunch.local_date <= end)
    for p in pq.all():
        k = (p.employee_email, p.local_date)
        ch = max(p.created_at or "", p.adjusted_at or "")
        if ch > last_change.get(k, ""):
            last_change[k] = ch
    for r in rows:
        m = {}
        for a in day_apps:
            if a.employee_email != r["email"]:
                continue
            m[a.period_start] = {
                "id": a.id, "by": a.approved_by, "at": a.approved_at,
                "workedMin": a.worked_min,
                "stale": last_change.get((a.employee_email, a.period_start), "") > (a.approved_at or ""),
            }
        r["dayApprovals"] = m
        a = approvals.get(r["email"])
        r["approval"] = ({"id": a.id, "by": a.approved_by, "at": a.approved_at,
                          "workedMin": a.worked_min,
                          "stale": any(v > (a.approved_at or "")
                                       for (em, _d), v in last_change.items() if em == r["email"])}
                         if a else None)
    # The company's id beside its name (_team_rows' "company"): the Payroll
    # screen's per-company QuickBooks IIF asks export.iif by id (Oct 16).
    co_ids = {(e.work_email or "").lower(): (e.company or "")
              for e in db.query(NexusEmployee.work_email, NexusEmployee.company).all() if e.work_email}
    zones = _employee_tzs(db, [r["email"] for r in rows])
    for r in rows:
        r["companyId"] = co_ids.get(r["email"], "")
        # The EMPLOYEE's IANA zone (the one their own Time Sheet reads in), so
        # People > Time shows and edits punches on their clock, not the
        # viewer's browser (Oct 20).
        r["timeZone"] = zones[(r["email"] or "").lower()]
    # Where each person's Time Sheet is in its review (Neil, 11/04/2026: the
    # team list shows it) - two queries for every row, never one per person.
    review_of, final_of = _team_review_status(db, [r["email"] for r in rows], start, end)
    for r in rows:
        r["review"] = review_of.get(r["email"]) or {"status": "not_submitted", "agreedAt": ""}
        r["finalized"] = r["email"] in final_of
    return _no_pay(db, user, {"rows": rows})


@router.get("/team/former")
def team_former(user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    """People who left (inactive / offboarded) and have punches - SwipeClock
    history included - inside the caller's team scope, each with the first
    and last day they punched (Charmi, 12/02/2026: "we should be able to see
    time cards for the inactive ones too"). The Payroll list lists someone
    only for a period they worked in (_left_before), so the screen finds a
    leaver here and opens the period of their last day. Names and days only."""
    from sqlalchemy import func
    vis = _visible_emails(db, user)
    gone = {(e.work_email or "").lower(): e for e in db.query(NexusEmployee).all()
            if e.work_email and (e.status or "active") in ("inactive", "offboarded")}
    if vis is not None:
        vis = {(v or "").lower() for v in vis}
        gone = {em: e for em, e in gone.items() if em in vis}
    if not gone:
        return {"rows": []}
    low = func.lower(TimePunch.employee_email)
    span = (db.query(low, func.min(TimePunch.local_date), func.max(TimePunch.local_date))
            .filter(TimePunch.voided == 0, low.in_(list(gone)))
            .group_by(low).all())
    rates = {(r.employee_email or "").lower(): (getattr(r, "pay_type", None) or "hourly")
             for r in db.query(PayrollRate).all()}
    rows = []
    for em, first, last in span:
        e = gone.get(em)
        if e is None:
            continue
        rows.append({"email": e.work_email, "name": f"{e.first_name or ''} {e.last_name or ''}".strip() or em,
                     "firstDay": first or "", "lastDay": last or "",
                     "payType": rates.get(em, "hourly")})
    rows.sort(key=lambda r: r["name"].lower())
    return {"rows": rows}


def _team_review_status(db: Session, emails: list, start: str, end: str) -> tuple[dict, set]:
    """({email: {"status", "agreedAt"}}, {finalized emails}) for the team list.
    The review that counts is the one whose period holds the MIDDLE day of
    [start, end] - so a salaried person's monthly review is found from a
    bi-weekly window too - with a status in timesheet_review.ACTIVE or
    completed, the newest (created_at) per person. Finalized = a live
    TimeApproval of kind 'final' over that same middle day."""
    if not emails or not start or not end:
        return {}, set()
    try:
        d0, d1 = date.fromisoformat(start[:10]), date.fromisoformat(end[:10])
    except ValueError:
        return {}, set()
    mid = (d0 + timedelta(days=max(0, (d1 - d0).days) // 2)).isoformat()
    from models import TimesheetReview
    import timesheet_review as _tsr
    emails = list(emails)
    latest = {}
    for rv in (db.query(TimesheetReview)
               .filter(TimesheetReview.employee_email.in_(emails), TimesheetReview.period_start <= mid,
                       TimesheetReview.period_end >= mid,
                       TimesheetReview.status.in_(_tsr.ACTIVE + ("completed",))).all()):
        cur = latest.get(rv.employee_email)
        if cur is None or (rv.created_at or "") > (cur.created_at or ""):
            latest[rv.employee_email] = rv
    review_of = {em: {"status": rv.status, "agreedAt": rv.agreed_at or ""} for em, rv in latest.items()}
    final_of = {em for (em,) in (db.query(TimeApproval.employee_email)
                                 .filter(TimeApproval.employee_email.in_(emails), TimeApproval.revoked == 0,
                                         TimeApproval.kind == "final", TimeApproval.period_start <= mid,
                                         TimeApproval.period_end >= mid).all())}
    return review_of, final_of


@router.get("/billable-by-location")
def billable_by_location(start: str = "", end: str = "",
                         user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    """Billable time BY LOCATION for the visible team over [start,end] (Neil,
    Aug 25 - a worker splits a shift across rental properties; extract the time
    per property so maintenance is billable). Per employee:
      - byLocation: priced worked-minutes per work site from the timecard
        segments (each in->out segment bills to the site it was clocked in
        from - so clocking out at A and in at B splits correctly);
      - pingByLocation: GPS-verified minutes per site from the mobile tracking
        trail, which catches an A->B move WITHIN a single clock-in (present only
        when the field app was running). Both ignore personal geofences
        (_geofence_site) so each point resolves to the actual property site."""
    scope = _visible_emails(db, user)
    roster = _team_rows(db, start, end, only_emails=scope)   # hourly people in scope, with names
    names = {r["email"]: r["name"] for r in roster}
    emails = list(names.keys())

    # Segment-based, priced, per location (the reliable billing baseline).
    seg_by_email = {}
    for em in emails:
        card = _compute_timecard(db, em, start, end)
        bl = [x for x in (card.get("byLocation") or []) if x.get("workedMin", 0) > 0]
        if bl:
            seg_by_email[em] = bl

    # Ping-based minutes per site (GPS trail). Re-attribute each ping to the
    # nearest ACTUAL work site (site-only), independent of what was stamped at
    # ingest, so personal geofences don't collapse a multi-property day.
    sites = db.query(HrWorkSite).all()
    cap_sec = _TRACK_INTERVAL_SEC * 2       # never credit a gap longer than two intervals
    ping_min = {}                            # email -> {(siteId, siteName): minutes}
    if emails:
        pings = (db.query(TrackPing)
                 .filter(TrackPing.employee_email.in_(emails),
                         TrackPing.local_date >= (start or "0"),
                         TrackPing.local_date <= (end or "9"),
                         TrackPing.lat != "", TrackPing.lng != "")
                 .order_by(TrackPing.employee_email, TrackPing.session_id, TrackPing.at).all())
        # group by (email, session) so we only credit intervals within one shift
        from itertools import groupby
        for (em, _sid), grp in groupby(pings, key=lambda p: (p.employee_email, p.session_id)):
            seq = list(grp)
            for i, p in enumerate(seq):
                nxt = seq[i + 1] if i + 1 < len(seq) else None
                t0, t1 = _parse_iso(p.at), (_parse_iso(nxt.at) if nxt else None)
                secs = min(cap_sec, (t1 - t0).total_seconds()) if (t0 and t1) else 0
                if secs <= 0:
                    continue
                try:
                    g = _geofence_site(db, float(p.lat), float(p.lng), int(p.accuracy_m or 0), sites=sites)
                except (TypeError, ValueError):
                    continue
                if g.get("geo_status") != "in_fence" or not g.get("work_site_id"):
                    continue   # inside no fence: the NEAREST site is not where they were
                key = (g["work_site_id"], g["work_site_name"])
                ping_min.setdefault(em, {})[key] = ping_min.setdefault(em, {}).get(key, 0.0) + secs / 60.0

    out = []
    for em in emails:
        pbl = [{"workSiteId": sid, "workSite": nm, "minutes": int(round(m))}
               for (sid, nm), m in sorted((ping_min.get(em) or {}).items(), key=lambda kv: -kv[1])]
        bl = seg_by_email.get(em, [])
        if not bl and not pbl:
            continue   # nothing to bill for this person in the range
        out.append({"email": em, "name": names.get(em, em),
                    "byLocation": bl, "pingByLocation": pbl})
    out.sort(key=lambda r: -sum(x["workedMin"] for x in r["byLocation"]))
    return _no_pay(db, user, {"start": start, "end": end, "rows": out})


def _finalized_row(db: Session, email: str, d_start: str, d_end: str = ""):
    """The non-revoked HR FINALIZATION covering [d_start, d_end or d_start] -
    a finalized period is LOCKED: no punch edits, adds, voids, or re-approvals
    until HR unlocks it. Mirrors SwipeClock's '(finalized)' periods."""
    pre = _range_pre(db, d_start, d_end or d_start)
    if pre is not None:
        de = d_end or d_start
        return next((a for a in pre["finals"].get(email, ())
                     if a.period_start is not None and a.period_end is not None
                     and a.period_start <= d_start and a.period_end >= de), None)
    return (db.query(TimeApproval)
            .filter(TimeApproval.employee_email == email,
                    TimeApproval.revoked == 0,
                    TimeApproval.kind == "final",
                    TimeApproval.period_start <= d_start,
                    TimeApproval.period_end >= (d_end or d_start))
            .first())


def _guard_not_finalized(db: Session, email: str, d_start: str, d_end: str = ""):
    if _finalized_row(db, email, d_start, d_end):
        raise HTTPException(403, "This pay period is finalized and locked. Ask HR to unlock it before changing time records.")


def _guard_sick_left(db: Session, email: str, day: str, before: float, extra=(), own: bool = False) -> None:
    """Sick and Personal time never goes past the sick hours the person has
    left (Neil, 12/29/2026: Miranda's one 8 h day took a 4.5 h balance below
    zero). Called with the change flushed; `before` is open_sick_hours before
    it, so a change that adds none is never refused."""
    import india_contractor_pay
    import leave_balances
    after = leave_balances.open_sick_hours(db, email, day, extra)
    if after <= before:
        return
    have = leave_balances.available(db, email, "sick", day)
    if have is None or after <= have + 0.01 or india_contractor_pay.works_in_india(db, email):
        return
    left = max(0, round((have - before) * 60))
    who = "You have" if own else f"{_display_name(db, email)} has"
    db.rollback()       # nothing of the refused change stays behind
    raise HTTPException(400, f"{who} {left // 60}h {left % 60:02d}m of sick time left for {day[:4]}, and Personal time uses it too. "
                             "Enter only that much as Sick or Personal, and the rest as Vacation or leave it unpaid.")


def _open_sick(db: Session, email: str, day: str) -> float:
    import leave_balances
    return leave_balances.open_sick_hours(db, email, day)


def _inverted_days(punches: list, days: set) -> set:
    """Days (local_date) in `days` holding a clock-out that comes BEFORE a
    clock-in of the same day with nothing open ahead of it - the out-before-in
    a typo or a wrong edit makes. A lone clock-out with no clock-in that day is
    a missing punch, not an inversion, so it is not counted here.

    Neither is a lone clock-out whose next clock-in already has a clock-out
    of its own that day (11/17/2026, Valinda): she forgot to clock out on
    11/04 and pressed Clock Out at 8:42 AM on 11/05, a moment before that
    morning's clock-in. Adding the real 11/04 clock-out left that press
    standing alone, and it read as an out-before-in on 11/05 - every add on
    11/04 was refused while the time sheet showed it as Missing. The time
    sheet already lists such a press as a clock-out with no clock-in."""
    out, open_in = set(), False
    ordered = sorted(punches, key=lambda p: p.at or "")
    shift = [q for q in ordered if q.kind in ("in", "out")]
    pos = {id(q): k for k, q in enumerate(shift)}

    def needs_it(p) -> bool:
        """The same-day clock-in after `p` is left with no clock-out of its
        own - the case where `p` really was meant to close it."""
        k = pos[id(p)]
        nxt = next((j for j in range(k + 1, len(shift))
                    if shift[j].kind == "in" and shift[j].local_date == p.local_date), None)
        if nxt is None:
            return False
        after = shift[nxt + 1] if nxt + 1 < len(shift) else None
        return not (after is not None and after.kind == "out" and after.local_date == p.local_date)

    for p in ordered:
        if p.kind == "in":
            open_in = True
        elif p.kind == "out":
            if open_in:
                open_in = False
            elif p.local_date in days and needs_it(p):
                out.add(p.local_date)
    return out


def _break_outside_shift(punches: list, new_id: str) -> bool:
    """True when the break punch `new_id` lands while no clock-in is open -
    exactly the case _compute_timecard drops from the card."""
    open_in = False
    for p in sorted(punches, key=lambda p: p.at or ""):
        if p.kind == "in":
            open_in = True
        elif p.kind == "out":
            open_in = False
        elif p.id == new_id:
            return not open_in
    return False


def _uncounted_breaks(punches: list) -> dict:
    """Break punches the timecard silently drops, {id: why}: a second start
    while a break is already running ('start') or an end with none running
    ('end'). The same walk _compute_timecard pairs with. One outside a shift
    is _break_outside_shift's to say."""
    out, open_in, brk = {}, False, None
    for p in sorted(punches, key=lambda p: p.at or ""):
        if p.kind == "in":
            open_in, brk = True, None
        elif p.kind == "out":
            open_in, brk = False, None
        elif p.kind == "break_start" and open_in:
            if brk is None:
                brk = p
            else:
                out[p.id] = "start"
        elif p.kind == "break_end" and open_in:
            if brk is None:
                out[p.id] = "end"
            brk = None
    return out


def _guard_break_counts(db: Session, email: str, *, kind: str, at: str, local_date: str, tz_offset_min: int = 0,
                        punch_id: str = "", extra: list = None, asking: bool = False) -> None:
    """Refuse a typed break punch that would never count (12/23/2026: Fix a
    Break added a second start at 11:00 beside the one at 12:00, the card kept
    one of them and hid the other, and every try after that left more behind).
    For fixes typed on a time sheet only - a punch pressed on the clock is
    always recorded. `punch_id` = the punch being moved, else a new one.
    Neither may strand another break punch - except in a request (`asking`),
    where the other half is usually asked for next and nothing moves until
    it is approved."""
    from types import SimpleNamespace
    if kind not in ("break_start", "break_end"):
        return
    d = date.fromisoformat(local_date[:10])
    lo, hi = (d - timedelta(days=1)).isoformat(), (d + timedelta(days=1)).isoformat()
    # A punch the employee already asked to take off is as good as gone.
    going = {t for (t,) in db.query(PunchRequest.target_punch_id).filter(
        PunchRequest.employee_email == email, PunchRequest.status == "pending", PunchRequest.action == "remove").all()}
    now = [SimpleNamespace(id=p.id, kind=p.kind, at=p.at) for p in _live_punches(db, email, lo, hi) if p.id not in going]
    now += [SimpleNamespace(id=p.id, kind=p.kind, at=p.at) for p in (extra or [])]
    new_id = punch_id or "new"
    after = [p for p in now if p.id != new_id] + [SimpleNamespace(id=new_id, kind=kind, at=at[:19])]
    was, bad = _uncounted_breaks(now), _uncounted_breaks(after)
    when = _us_time(at, tz_offset_min)
    if new_id in bad and new_id not in was:
        if bad[new_id] == "start":
            raise HTTPException(400, f"A break is already running at {when}, so a second start would not count. "
                                     "Change the times of that break instead.")
        raise HTTPException(400, f"No break is running at {when}, so this end would not count. "
                                 "Add the break with both its start and its end.")
    if not asking and set(bad) - set(was):
        raise HTTPException(400, f"A break {'start' if kind == 'break_start' else 'end'} at {when} would leave part of "
                                 "another break without its other half. Use Edit Breaks to change both times together.")


def _guard_punch_order(db: Session, email: str, *, kind: str, at: str, local_date: str,
                       punch_id: str = "", extra: list = None) -> None:
    """Refuse a change that would put a clock-out before its clock-in (Oct 1:
    "Punch out time should not be before the punch in time"). Simulates the
    day (and its neighbours, for overnight shifts) with the change applied and
    compares with how it is now, so a day that is already wrong never blocks an
    unrelated fix. `punch_id` = the punch being moved (edit), else a new punch;
    `extra` = punches not yet real (an employee's pending add requests)."""
    from types import SimpleNamespace
    if kind not in KINDS or not at or not local_date:
        return
    try:
        d = date.fromisoformat(local_date[:10])
    except ValueError:
        return
    days = {(d + timedelta(days=k)).isoformat() for k in (-1, 0, 1)}
    cols = [c.key for c in TimePunch.__table__.columns]
    now = [SimpleNamespace(**{c: getattr(p, c) for c in cols})
           for p in _live_punches(db, email, min(days), max(days))]
    now += list(extra or [])
    after = [p for p in now if not (punch_id and p.id == punch_id)]
    new_id = punch_id or "new"
    after.append(SimpleNamespace(id=new_id, kind=kind, at=at[:19], local_date=local_date[:10]))
    if kind in ("break_start", "break_end"):
        # A break outside a clock-in / clock-out pair was accepted and then
        # silently skipped by the timecard pairing (Charmi, Oct 16: "I added the
        # break, I still do not see it"). Refuse it with the reason instead.
        if _break_outside_shift(after, new_id):
            when = d.strftime("%m/%d/%Y")
            raise HTTPException(400, f"A break has to fall inside a clock-in / clock-out on {when}. "
                                     "Add or fix the shift first, then the break.")
        return
    new_bad = _inverted_days(after, days) - _inverted_days(now, days)
    if new_bad:
        when = datetime.strptime(min(new_bad), "%Y-%m-%d").strftime("%m/%d/%Y")
        raise HTTPException(400, f"The clock-out can't be before the clock-in ({when}). "
                                 "Check the times - a clock-out has to come after the clock-in it closes.")


def _guard_review(db: Session, email: str, local_date: str, actor_email: str, *,
                  employee_request: bool = False, dry_run: bool = False) -> None:
    """Timesheet review (timesheet_review.py): one side edits at a time while a
    timesheet is being reviewed; a change after the manager approved reopens it,
    except HR's (Oct 16). `employee_request`: the employee's own punch fix - see
    guard_edit. `dry_run`: only check, change nothing."""
    import timesheet_review
    timesheet_review.guard_edit(db, email, local_date, actor_email, employee_request=employee_request,
                                dry_run=dry_run)


# ── Punch exceptions (SwipeClock "missing punch" model) ──────────────────────
# A period can't be cleanly signed off while any of these are open. `missing_out`
# / `out_without_in` corrupt the paired total, so they BLOCK approve + finalize;
# `unusually_long` is a loud warning that still pays (a real long shift).
_EXCEPTION_LABELS = {
    "missing_out":       "No clock-out - open shift, needs an out time",
    "out_without_in":    "Clock-out with no matching clock-in",
    "unusually_long":    "Unusually long shift (over 12h) - check for a missed punch",
    # Break never ended by its own punch - the day's clock-out closed it, so hours
    # of the day silently became unpaid break (Charmi, Aug 21). Blocks sign-off
    # like a missing punch: the real break end must be set (or overridden).
    "missing_break_end": "Break never ended - the clock-out closed it; set the real break end",
    "long_break":        "Unusually long break - check for a missed break end",
    # Companion to missing_out on auto-closed days (missing_out does the blocking).
    "auto_clock_out":    "No punch-out - Nexus auto-closed the shift at end of day; set the real end time",
}
_BLOCKING_EXCEPTIONS = ("missing_out", "out_without_in", "missing_break_end")


def _with_pending_fixes(db: Session, email: str, punches: list, start: str, end: str) -> list:
    """The punches as they will be once the employee's pending fixes are
    approved: proposed times applied, requested removals gone, requested
    additions in. Copies - nothing is written."""
    from types import SimpleNamespace
    cols = [c.key for c in TimePunch.__table__.columns]
    out = []
    for p in punches:
        c = SimpleNamespace(**{k: getattr(p, k) for k in cols})
        if c.edit_status == "pending" and c.pending_at:
            c.at = c.pending_at[:19]
            c.local_date = _local_date(c.at, c.tz_offset_min or 0)
        out.append(c)
    reqs = db.query(PunchRequest).filter(PunchRequest.employee_email == email,
                                         PunchRequest.status == "pending").all()
    gone = {r.target_punch_id for r in reqs if r.action == "remove"}
    out = [c for c in out if c.id not in gone]
    for r in reqs:
        if r.action == "add" and r.at and (not start or r.local_date >= start) and (not end or r.local_date <= end):
            blank = {k: None for k in cols}
            blank.update(id=r.id, employee_email=email, kind=r.punch_kind or "in", at=r.at[:19],
                         local_date=r.local_date, tz_offset_min=r.tz_offset_min or 0, voided=0)
            out.append(SimpleNamespace(**blank))
    return sorted(out, key=lambda c: c.at or "")


def _period_exceptions(db: Session, email: str, start: str, end: str, with_pending: bool = False) -> list:
    """[{date, type, label, blocking}] for a period - the SwipeClock 'missing
    punch' exceptions, derived from the same paired-shift flags approve/finalize
    already compute, over the period's own punches (_own_punches: a shift across
    midnight is the period's it started in). `with_pending`: as if
    the employee's pending punch fixes were approved (_with_pending_fixes) -
    what the employee's own Submit is judged on (Oct 1)."""
    lo, hi = _day_around(start, end)
    punches = _live_punches(db, email, lo, hi)
    if with_pending:
        punches = _with_pending_fixes(db, email, punches, lo, hi)
    return _exceptions_in(_own_punches(punches, start, end), end, _round_min(db, email), _break_cfg_for(db, email))


def _exceptions_in(punches: list, end: str, round_min: int, break_cfg: dict) -> list:
    """_period_exceptions over the period's own punches, already read."""
    summ = _day_summaries(punches, round_min, break_cfg=break_cfg)
    out = []
    for d in sorted(summ):
        if end and d > end:
            continue
        for f in sorted(summ[d].get("flags", [])):
            if f in _EXCEPTION_LABELS:
                out.append({"date": d, "type": f, "label": _EXCEPTION_LABELS[f],
                            "blocking": f in _BLOCKING_EXCEPTIONS})
    return out


def _blocking_exceptions(db: Session, email: str, start: str, end: str, with_pending: bool = False) -> list:
    return [e for e in _period_exceptions(db, email, start, end, with_pending) if e["blocking"]]


def _pending_fixes(db: Session, email: str, start: str, end: str) -> int:
    """How many of the employee's punch fixes for [start, end] wait on an approver."""
    reqs = (db.query(PunchRequest).filter(PunchRequest.employee_email == email, PunchRequest.status == "pending",
                                          PunchRequest.local_date >= start, PunchRequest.local_date <= end).count())
    edits = (db.query(TimePunch).filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                                        TimePunch.edit_status == "pending", TimePunch.local_date >= start,
                                        TimePunch.local_date <= end).count())
    return reqs + edits


# What each blocking exception is, in words a person can act on (Sep 29: the
# old message called every one a "missing clock-out", so a break that never
# ended sent people looking for a clock-out that was there all along).
_EXCEPTION_FIX = {
    "missing_out":       "no clock-out - add the out time",
    "out_without_in":    "a clock-out with no clock-in - add the in time or remove the out",
    "missing_break_end": "a break that never ended - click its Break time to set when it ended",
}


def _exception_summary(exc: list) -> str:
    """'08/05/2026: a break that never ended - ...; 08/12/2026: no clock-out - ...'"""
    def us(d):
        try:
            return datetime.strptime(d, "%Y-%m-%d").strftime("%m/%d/%Y")
        except (TypeError, ValueError):
            return d or ""
    seen, parts = set(), []
    for e in sorted(exc, key=lambda x: (x["date"], x["type"])):
        key = (e["date"], e["type"])
        if key not in seen:
            seen.add(key)
            parts.append(f"{us(e['date'])}: {_EXCEPTION_FIX.get(e['type'], e.get('label') or e['type'])}")
    return "; ".join(parts)


def _exceptions_409(exc: list, can_override: bool = True):
    """`can_override`: the caller has an override (approve / finalize take
    allow_exceptions); agreeing to a timesheet review does not."""
    n = len(exc)
    raise HTTPException(409, {
        "code": "unresolved_exceptions",
        "message": (f"Fix {'this' if n == 1 else f'these {n} problems'} on the time sheet before sign-off - "
                    f"{_exception_summary(exc)}."
                    + (" Or override to sign off anyway." if can_override
                       else " Or send it back to the employee to fix.")),
        "exceptions": exc})


def _people_meta(db: Session, emails) -> dict:
    """{email: {name, department}} for the People Action Log's filters (Neil,
    10/06: "filters by department, so HR can handle everything in Ops")."""
    ems = {(e or "").lower() for e in emails if e}
    if not ems:
        return {}
    out = {}
    for e in db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email).in_(ems)).all():
        nm = (e.display_name or f"{e.first_name or ''} {e.last_name or ''}").strip()
        out[(e.work_email or "").lower()] = {"name": nm, "department": (e.department or "").strip()}
    return out


def _clocked_in_now(db: Session, email: str):
    """The local date of the shift this person is working RIGHT NOW (last punch
    is a clock-in or a break, inside the 16-hour pairing guard), else None.
    That shift has no clock-out yet because it has not ended - it is not a
    missing punch (Neil, 10/06: "she's working today, this should not pop up")."""
    return _clocked_in_many(db, [email]).get(email)


def _clocked_in_many(db: Session, emails: list) -> dict:
    """{email: _clocked_in_now} for everyone in `emails` who is working, in one read."""
    # Older than this the last punch is stale, whatever it is.
    since = (datetime.now(timezone.utc) - timedelta(minutes=2 * _MAX_SHIFT_MIN)).strftime("%Y-%m-%dT%H:%M:%S")
    by: dict = {}
    for p in (db.query(TimePunch).filter(TimePunch.employee_email.in_(list(emails)), TimePunch.voided == 0, TimePunch.at >= since)
              .order_by(TimePunch.at, TimePunch.created_at).all()):
        by.setdefault(p.employee_email, []).append(p)
    out = {}
    for em, ps in by.items():
        if ps[-1].kind == "out" or _stale_open_shift(ps[-1]):
            continue
        # The open shift's date is its clock-in's, which can be the day before an
        # overnight break punch.
        out[em] = next((p for p in reversed(ps) if p.kind == "in"), ps[-1]).local_date
    return out


@router.get("/exceptions")
def list_exceptions(start: str, end: str, user: dict = Depends(require_team_write),
                    db: Session = Depends(get_db)):
    """SwipeClock 'Show Missing Only': every unresolved punch exception across the
    manager's team for a period, so they get fixed before payroll runs. Team-scoped
    (a manager sees their reports; an admin sees everyone with punches in range).
    A shift still in progress is not reported as missing its clock-out."""
    scope = _visible_emails(db, user)
    lo, hi = _day_around(start, end)
    q = db.query(TimePunch).filter(TimePunch.voided == 0, TimePunch.local_date >= lo, TimePunch.local_date <= hi)
    if scope is not None:
        q = q.filter(TimePunch.employee_email.in_(scope))
    by: dict = {}
    for p in q.order_by(TimePunch.at).all():
        by.setdefault(p.employee_email, []).append(p)
    # Everyone's pay rules from two reads and one per company, never per person (12/31/2026).
    co_of = {(e or "").lower(): c or "" for e, c in db.query(NexusEmployee.work_email, NexusEmployee.company).all()}
    ot_rule = {r.employee_email: (r.overtime_rule or "ca") for r in db.query(PayrollRate).all()}
    rules: dict = {}
    found = {}
    for em, ps in by.items():
        co = co_of.get((em or "").lower(), "")
        if co not in rules:
            rnd = _rounding_cfg(db, co)
            rules[co] = (rnd["nearestMin"] if rnd["enabled"] else 0, _breakpolicy_cfg(db, co))
        rmin, bp = rules[co]
        exc = _exceptions_in(_own_punches(ps, start, end), end, rmin,
                             {**bp, "enabled": bp["enabled"] and ot_rule.get(em, "ca") == "ca"})
        if exc:
            found[em] = exc
    working = _clocked_in_many(db, list(found)) if found else {}
    out = []
    for em, exc in found.items():
        live = working.get(em)
        if live:
            exc = [e for e in exc if not (e["date"] == live and e["type"] == "missing_out")]
        if exc:
            out.append({"email": em, "exceptions": exc,
                        "blocking": sum(1 for e in exc if e["blocking"])})
    meta = _people_meta(db, [r["email"] for r in out])
    for r in out:
        m = meta.get((r["email"] or "").lower(), {})
        r["name"] = m.get("name") or r["email"]
        r["department"] = m.get("department", "")
    out.sort(key=lambda r: (-r["blocking"], r["email"]))
    return out


class ApprovalIn(BaseModel):
    email: str
    start: str = ""
    end: str = ""
    days: Optional[List[str]] = None     # per-day mode: approve these dates
    note: Optional[str] = ""
    # SwipeClock parity: unresolved missing/unmatched punches block sign-off.
    # An approver can knowingly override (their sign-off is on record either way).
    allow_exceptions: bool = False


_OWN_APPROVAL = "You can't approve your own time sheet - your manager or HR approves it."
_OWN_EDIT = ("You can't change your own time sheet directly. Send a punch fix request from your "
             "Time Sheet and your manager or HR approves it.")


def _refuse_own_time(user: dict, employee_email: str, message: str) -> None:
    """Nobody approves or directly changes their own time (Oct 19, time-
    integrity audit). A manager's or administrator's team scope includes
    themself, so the manager routes let them approve their own days (which
    the IIF export counts as approved, past review and the signature) and
    add, move or void their own punches. HR is the same: timesheet_review.
    is_hr is never true on your own card. Their own fixes go through a punch
    fix request, which reaches their manager / HR contact / the Global
    Admins (_notify_approvers) - one Global Admin decides another's."""
    if _is_own(user, employee_email):
        raise HTTPException(403, message)


def _is_own(user: dict, employee_email: str) -> bool:
    """Theirs as themselves or as the real person behind Act As - acting as
    your manager is no way to decide your own time (own_pay.py's rule)."""
    em = (employee_email or "").strip().lower()
    return bool(em) and em in {(user.get(k) or "").strip().lower() for k in ("email", "real_email")}


def _refuse_own_leave(user: dict, employee_email: str) -> None:
    """Act As: the real person never decides their own leave as someone else."""
    if user.get("acting_as") and (employee_email or "").strip().lower() == (user.get("real_email") or "").strip().lower():
        raise HTTPException(403, "This is your own time off - you can't decide it while acting as someone.")


@router.post("/approvals")
def approve_timecard(body: ApprovalIn, user: dict = Depends(require_team_write),
                     db: Session = Depends(get_db)):
    email = body.email.strip().lower()
    _refuse_own_time(user, email, _OWN_APPROVAL)
    _lock_time_sheet(db, email)
    scope = _visible_emails(db, user)
    if scope is not None and email not in scope:
        raise HTTPException(403, "You can only approve your own team's time sheets.")
    if body.days:
        for _d in body.days:
            _guard_not_finalized(db, email, _d)
    elif body.start and body.end:
        _guard_not_finalized(db, email, body.start, body.end)
    # SwipeClock parity: a period with unresolved missing/unmatched punches can't
    # be approved until fixed (or explicitly overridden). Same paired-shift flags
    # the timesheet shows - so the approver never locks in a corrupted total.
    if not body.allow_exceptions:
        if body.days:
            exc = [e for _d in sorted({d for d in body.days if d})
                   for e in _blocking_exceptions(db, email, _d, _d)]
        elif body.start and body.end:
            exc = _blocking_exceptions(db, email, body.start, body.end)
        else:
            exc = []
        if exc:
            _exceptions_409(exc)
    now = _now_iso()

    # ── Per-day mode: one approval row per date; re-approving a changed day
    # replaces the stale row (the old one stays, revoked, for audit). ──
    if body.days:
        days = sorted({d for d in body.days if d})
        out = {}
        for day in days:
            worked = _day_summaries(_period_punches(db, email, day, day), _round_min(db, email),
                                    break_cfg=_break_cfg_for(db, email)).get(day, {}).get("workedMin", 0)
            old = (db.query(TimeApproval)
                   .filter(TimeApproval.employee_email == email,
                           TimeApproval.period_start == day, TimeApproval.period_end == day,
                           TimeApproval.revoked == 0).first())
            if old:
                old.revoked = 1
                old.revoked_by = user["email"]
            row = TimeApproval(id=str(uuid.uuid4()), employee_email=email,
                               period_start=day, period_end=day, worked_min=worked,
                               approved_by=user["email"], approved_at=now,
                               note=(body.note or "").strip()[:300])
            db.add(row)
            out[day] = {"id": row.id, "by": row.approved_by, "at": now,
                        "workedMin": worked, "stale": False}
        total = sum(v["workedMin"] for v in out.values())
        label = _us_day(days[0]) if len(days) == 1 else f"{_us_span(days[0], days[-1])} ({len(days)} days)"
        _hr_notify(db, email, "Time Sheet Approved",
                   f"Your hours for {label} ({total // 60}h {total % 60:02d}m) were approved for payroll.",
                   action={"view": "timeclock", "sub": ""})
        db.commit()
        return {"days": out}

    # ── Legacy whole-range mode ──
    existing = (db.query(TimeApproval)
                .filter(TimeApproval.employee_email == email,
                        TimeApproval.period_start == body.start,
                        TimeApproval.period_end == body.end,
                        TimeApproval.revoked == 0,
                        # ONLY a prior MANAGER approval blocks re-approval - the employee's
                        # own signature and the HR finalization share this table + period
                        # bounds (kind 'employee_sign' / 'final') and must not count.
                        TimeApproval.kind == "manager").first())
    if existing:
        raise HTTPException(409, "Already approved for this period")
    worked = sum(v["workedMin"] for v in _day_summaries(
        _period_punches(db, email, body.start, body.end), _round_min(db, email),
        break_cfg=_break_cfg_for(db, email)).values())
    row = TimeApproval(id=str(uuid.uuid4()), employee_email=email,
                       period_start=body.start, period_end=body.end,
                       worked_min=worked, approved_by=user["email"], approved_at=now,
                       note=(body.note or "").strip()[:300])
    db.add(row)
    _hr_notify(db, email, "Time Sheet Approved",
               f"Your hours for {_us_span(body.start, body.end)} ({worked // 60}h {worked % 60:02d}m) "
               f"were approved for payroll.",
               ref_id=row.id, action={"view": "timeclock", "sub": ""})
    db.commit()
    return {"id": row.id, "by": row.approved_by, "at": row.approved_at, "workedMin": worked}


@router.patch("/approvals/{approval_id}")
def revoke_approval(approval_id: str, user: dict = Depends(require_team_write),
                    db: Session = Depends(get_db)):
    row = db.query(TimeApproval).filter(TimeApproval.id == approval_id).first()
    if not row:
        raise HTTPException(404, "Approval not found")
    # Scope: a company-scoped admin may only revoke approvals for their own
    # people (matches approve_timecard). 404 (not 403) so out-of-scope approval
    # ids don't leak.
    scope = _visible_emails(db, user)
    if scope is not None and (row.employee_email or "").lower() not in scope:
        raise HTTPException(404, "Approval not found")
    _refuse_own_time(user, row.employee_email, _OWN_APPROVAL)
    # A finalized period is HR's to open, with a reason, its leave and invoice
    # taken back and a new signature (unfinalize_timecard) - never from here.
    if (row.kind or "") == "final":
        raise HTTPException(403, "This time sheet is finalized. Only HR can open it again, with Unlock on the time sheet.")
    row.revoked = 1
    row.revoked_by = user["email"]
    db.commit()
    return {"ok": True}


class PunchAdjust(BaseModel):
    at: Optional[str] = None
    note: Optional[str] = None
    void: Optional[bool] = None
    adjust_note: Optional[str] = ""
    work_site_id: Optional[str] = None   # reassign the punch's location (curated work site); "" clears it
    category: Optional[str] = None       # job-costing / cost-code tag on the punch


def _signoff_state(db: Session, email: str, start: str, end: str) -> dict:
    """Both sign-off levels for one employee-period, for the timecard header:
    the manager approval (kind 'manager' / legacy NULL) and the HR finalization."""
    rows = (db.query(TimeApproval)
            .filter(TimeApproval.employee_email == email, TimeApproval.revoked == 0,
                    TimeApproval.period_start == start, TimeApproval.period_end == end).all())
    # Latest punch change in the period. A sign-off older than this is STALE - the
    # hours changed after it was signed/approved/finalized, so it must not read as
    # a clean sign-off on the current numbers.
    # A voided punch counts: its hours went.
    last_change = ""
    for p in (db.query(TimePunch.created_at, TimePunch.adjusted_at)
              .filter(TimePunch.employee_email == email,
                      TimePunch.local_date >= start, TimePunch.local_date <= end).all()):
        ch = max(p.created_at or "", p.adjusted_at or "")
        if ch > last_change:
            last_change = ch
    approval = finalized = signed = None
    for r in rows:
        d = {"by": r.approved_by, "at": r.approved_at, "workedMin": r.worked_min,
             "stale": bool(last_change and last_change > (r.approved_at or ""))}
        k = r.kind or "manager"
        if k == "final":
            finalized = d          # note holds the rate/rule snapshot, not a name
        elif k == "employee_sign":
            d["name"] = r.note or ""   # employee-sign stores the signer's name in note
            signed = d
        else:
            approval = d
    return {"approval": approval, "finalized": finalized, "signed": signed}


class SignTimecardIn(BaseModel):
    start: str = ""     # pay-period start (Sunday); omit for the current period


@router.post("/my-timecard/sign")
def sign_my_timecard(body: SignTimecardIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Employee attests their OWN timecard for the period - records their name and a
    timestamp (electronic sign-off). Reuses TimeApproval with kind='employee_sign'.
    Re-signing replaces the prior signature (e.g. after a correction). A later punch
    change makes the signature go stale (see _team_rows / the timecard header).

    Retired (Sep 2026): the employee now signs in Nexus Sign at the end of the
    review (timesheet_review.py), so this one-click path would be a way around
    the manager and HR. Kept as a clear refusal for any old client."""
    raise HTTPException(410, "Time sheets are now signed in Nexus Sign. Submit your time sheet for "
                             "review; once your manager agrees you'll be asked to sign it.")


class FinalizeIn(BaseModel):
    email: str
    start: str
    end: str
    allow_exceptions: bool = False   # override unresolved missing/unmatched punches
    reason: str = ""                 # /unfinalize: why HR unlocks it (required there)


@router.post("/finalize")
def finalize_route(body: FinalizeIn, user: dict = Depends(require_administrator),
                   db: Session = Depends(get_db)):
    """HR's own Finalize. Who may call it is checked HERE: the signature, the
    re-lock and the close-outs call finalize_timecard in-process, as whoever
    approved, and have done their own checks."""
    import timesheet_review
    email = body.email.strip().lower()
    _refuse_own_time(user, email, "You can't finalize your own time sheet - another administrator or HR does.")
    scope = _visible_emails(db, user)
    if scope is not None and email not in scope:
        raise HTTPException(403, "You can only finalize time sheets for your own companies.")
    if not timesheet_review.is_hr(db, user["email"], email):
        raise HTTPException(403, "Only HR or a Super Administrator can finalize a time sheet.")
    _lock_time_sheet(db, email)
    return finalize_timecard(body, user, db)


def finalize_timecard(body: FinalizeIn, user: dict, db: Session):
    """HR's second-level sign-off (SwipeClock 'finalize'): locks the period -
    punch edits/adds/approvals 403 until /unfinalize. The caller has checked
    who may (finalize_route, timesheet_review)."""
    email = body.email.strip().lower()
    # Finalizing is the last sign-off - never on your own card (Oct 19).
    _refuse_own_time(user, email, "You can't finalize your own time sheet - another administrator or HR does.")
    if not body.start or not body.end:
        raise HTTPException(400, "start and end are required")
    if _finalized_row(db, email, body.start, body.end):
        raise HTTPException(409, "Already finalized for this period")
    # SwipeClock parity: unresolved missing/unmatched punches block finalize -
    # payroll can't lock a period that still has a phantom or dangling shift.
    if not body.allow_exceptions:
        exc = _blocking_exceptions(db, email, body.start, body.end)
        if exc:
            _exceptions_409(exc)
    # India Contractor Extra Time (Oct 27 2026): pay is not final while a
    # claim of the month waits on a decision - Allow Exceptions overrides
    # punch exceptions only, never a pending claim (release review).
    from routers import extra_time
    if extra_time.pending_count(db, email, body.start, body.end):
        raise HTTPException(409, "An Extra Time claim for this month is still pending - approve or "
                                 "decline it first.")
    # Freeze the pay rate + OT rule as of finalize, so a later change can't
    # re-price this locked, paid period (see _compute_timecard).
    _rr = db.query(PayrollRate).filter(PayrollRate.employee_email == email).first()
    _is_fixed = ((getattr(_rr, "pay_type", None) or "hourly") == "fixed") if _rr else False
    _fixed_snap = {}
    if _is_fixed:
        # PIN the whole fixed result as-of-finalize: statuses key off "today", so a
        # month finalized mid-month would otherwise re-price as its days elapse.
        _fcard = _fixed_card(db, email, body.start)
        _ft = _fcard.get("totals", {})
        worked = _ft.get("workedMin", 0)   # unrounded - matches the fixed card + the sign
        _fixed_snap = {k: _ft.get(k) for k in ("totalPay", "deduction", "weekendBonus",
                       "missedFullDays", "missedHalfDays", "weekendDaysWorked", "missedReasons")}
        # India Contractor policy (Oct 27 2026): the policy version and the
        # whole reconciliation, day by day, so a later rule change, a leave
        # balance moving or a claim never re-prices this month. Only an
        # in-scope card carries the key.
        if _fcard.get("indiaPolicy"):
            _fixed_snap["indiaPolicy"] = india_contractor_pay.snapshot(_fcard)
    else:
        # The card's own total - what is paid, an auto-lunch taken out.
        worked = _compute_timecard(db, email, body.start, body.end)["totals"]["workedMin"]
    # The rate each day of the period was priced at on the live card (the dated
    # history, _rate_on) - frozen day by day (Oct 17 2026, Neil). One rate for
    # the whole period (the person's CURRENT rate) re-priced every day of a
    # period with a raise inside it, or one entered early with a later
    # effective date, at the wrong rate the moment it was finalized.
    _hist = _rate_history(db, email)
    _d0, _d1 = date.fromisoformat(body.start), date.fromisoformat(body.end)
    _day_rates = {}
    if _hist:
        _dd = _d0
        while _dd <= _d1:
            _day_rates[_dd.isoformat()] = float(_rate_on(db, email, _dd.isoformat(), hist=_hist, rate_row=_rr)["hourlyRate"])
            _dd += timedelta(days=1)
    _headline = _day_rates.get(body.end, float(_rr.hourly_rate) if _rr else 0.0)
    # The differential / call-back rules in force (pay_premiums.py), frozen so
    # a later rule change never re-prices this period. Off = not stored.
    _prem = {} if _is_fixed else _pay_premiums_for(db, email, _rr)
    # CA meal / rest premiums (ca_breaks.py) freeze with the period - only a
    # card that has some carries the key, so every other snapshot is unchanged.
    # ("premiums" is the differential / call-back rules' key - pay_premiums.py.)
    _break_snap = {}
    if not _is_fixed and ca_breaks.in_scope(db, email, _rr, _load_rate=False):
        _pr = [{"date": p.local_date, "kind": p.kind}
               for p in ca_breaks.premium_rows(db, email, body.start, body.end)]
        if _pr:
            _break_snap = {"breakPremiums": _pr}
    # Snapshot BOTH pay models so neither an hourly rate nor a fixed salary can
    # retro-price this locked, paid period after a later change (see
    # _compute_timecard and _fixed_card, which read this back for finalized periods).
    _snap = json.dumps({"rate": _headline,
                        **({"rates": _day_rates} if _day_rates else {}),
                        "rule": (getattr(_rr, "overtime_rule", None) or "ca") if _rr else "ca",
                        "payType": (getattr(_rr, "pay_type", None) or "hourly") if _rr else "hourly",
                        "currency": (getattr(_rr, "currency", None) or "USD") if _rr else "USD",
                        # The salary in effect on the period's last day, not a raise keyed early for later.
                        "monthlySalary": (float(_rate_on(db, email, body.end, hist=_hist, rate_row=_rr)["monthlySalary"]) if _hist
                                          else (float(getattr(_rr, "monthly_salary", 0) or 0) if _rr else 0.0)),
                        "fullDayHours": float(getattr(_rr, "full_day_hours", 8) or 8) if _rr else 8.0,
                        # The company's time rules in force (12/31/2026): a later change to them,
                        # or a move to another company, never changes these hours.
                        "timeRules": _time_rules(db, _company_of(db, email)),
                        **_fixed_snap,
                        **({"premiums": _prem} if _prem else {}),
                        **_break_snap})
    row = TimeApproval(id=str(uuid.uuid4()), employee_email=email,
                       period_start=body.start, period_end=body.end, worked_min=worked,
                       approved_by=user["email"], approved_at=_now_iso(), kind="final",
                       note=_snap)
    db.add(row)
    # The last time sheet of the company's period: tell HR the QuickBooks
    # export is ready (Neil, Oct 19). Never blocks the finalize.
    try:
        _notify_period_ready(db, email, body.start, body.end, _is_fixed)
    except Exception as _ready_err:  # noqa: BLE001
        print(f"[payroll-ready] {email} {body.start}: {_ready_err}")
    # Signed snapshot for the employee's record - the finalized hours plus all three
    # signatures (their own, the manager's approval, this HR finalization). The
    # just-added finalize row isn't flushed yet, so it's passed in explicitly.
    _so = _signoff_state(db, email, body.start, body.end)

    def _sig(s, label, by="", at=""):
        by = (s.get("by") if s else "") or by
        at = (s.get("at") if s else "") or at
        if not at:
            return f"{label} (not signed)"
        who = (s.get("name") if s else "") or by.split("@")[0].replace(".", " ").title()
        return f"{label} {who} ({_us_day(at)})"

    _sigs = "; ".join([
        _sig(_so.get("signed"), "signed by"),
        _sig(_so.get("approval"), "approved by"),
        _sig(None, "finalized by", user["email"], row.approved_at),
    ])
    _hr_notify(db, email, "Time Sheet Finalized",
               f"Your time sheet {_us_span(body.start, body.end)} is finalized for payroll "
               f"({worked // 60}h {worked % 60:02d}m) and locked. Signatures: {_sigs}.",
               action={"view": "timeclock", "sub": "timesheet"})
    # Paid leave (leave_balances.py, Oct 19): the vacation this period earned
    # and the sick / vacation it paid. Never blocks payroll.
    try:
        import leave_balances
        leave_balances.record_period(db, email, body.start, body.end, row.id, user["email"])
    except Exception as _leave_err:  # noqa: BLE001
        print(f"[leave] could not record {email} {body.start}-{body.end}: {_leave_err}")
    # Salary advance repayments (salary_advance.py, Oct 27): record what this
    # card takes for each installment in the period and carry any shortfall
    # forward - before the contractor invoice, which reads it. Never blocks.
    try:
        import salary_advance
        salary_advance.on_finalize(db, email, body.start, body.end, row.id, user["email"])
    except Exception as _adv_err:  # noqa: BLE001
        print(f"[salary-advance] could not record {email} {body.start}-{body.end}: {_adv_err}")
    # A contractor's invoice for the period (contractor_invoices.py, Oct 21):
    # a draft and a bell to HR only - the email goes on HR's click, never here.
    try:
        from routers import contractor_invoices
        contractor_invoices.draft_for(db, email, row)
    except Exception as _inv_err:  # noqa: BLE001
        print(f"[contractor-invoices] could not draft {email} {body.start}-{body.end}: {_inv_err}")
    db.commit()
    # California vacation (ca_vacation.py), after the commit so it reads the
    # finalized card. Never blocks payroll: the daily pass tries again.
    try:
        import ca_vacation
        ca_vacation.sync(db, email, user["email"])
        db.commit()
    except Exception as _cav_err:  # noqa: BLE001
        db.rollback()
        print(f"[ca-vacation] could not post {email} {body.start}-{body.end}: {_cav_err}")
    return {"finalized": {"by": row.approved_by, "at": row.approved_at, "workedMin": worked}}


PAYROLL_READY_TITLE = "Payroll Ready to Export"
PAYROLL_READY_REF = "payroll-ready:"


def payroll_ready_ref(company: str, start: str, end: str) -> str:
    """The record a "Payroll Ready to Export" notice is about: one company's
    pay period."""
    return f"{PAYROLL_READY_REF}{company}:{start}:{end}"


def _period_people(db: Session, company: str, start: str, end: str, is_fixed: bool) -> set:
    """Who must be finalized before the company's period is ready to export:
    the company's people with punches in it on the same pay basis (hourly by
    period, salaried by month), never the time-tracking exempt. ONE rule -
    the bell rings on it (_notify_period_ready) and the half-hourly check
    settles on it (bell_checks/payroll.py)."""
    _end_nx = (date.fromisoformat(end) + timedelta(days=1)).isoformat()
    punched = {(e or "").lower() for (e,) in db.query(TimePunch.employee_email)
               .filter(TimePunch.voided == 0, TimePunch.at >= start, TimePunch.at < _end_nx).distinct().all()}
    staff = {(e.work_email or "").lower() for e in db.query(NexusEmployee.work_email)
             .filter(NexusEmployee.company == company, NexusEmployee.work_email != "").all()}
    exempt = time_tracking_exempt_emails(db)
    # Hourly people by period, salaried people whose own period is this one -
    # a bi-weekly salary shares the hourly period (11/06/2026).
    monthly = bool(is_fixed) and (start, end) == _month_bounds(start)
    return {p for p in (punched & staff) - set(exempt)
            if (_fixed_bounds(db, p, start) == (start, end) if _pay_type(db, p) == "fixed" else not monthly)}


def _period_finalized(db: Session, start: str, end: str) -> set:
    """Who has a live HR finalization of exactly this period."""
    return {(e or "").lower() for (e,) in db.query(TimeApproval.employee_email)
            .filter(TimeApproval.kind == "final", TimeApproval.revoked == 0,
                    TimeApproval.period_start == start, TimeApproval.period_end == end).all()}


def _notify_period_ready(db: Session, email: str, start: str, end: str, is_fixed: bool) -> None:
    """When the time sheet just finalized is the last open one of its
    company's pay period, one bell to that company's HR contact: the period
    is ready for the QuickBooks export, with the sick / vacation hours in it
    so QuickBooks knows what leave was used (Neil, Oct 19: "Charmi should get
    some sort of a notification on her exported time card file"). "Everyone"
    = the company's people with punches in the period on the same pay basis
    (hourly by period, salaried by month). Once per company and period: a
    notice settled since (the export was downloaded, or an Unlock made the
    period not ready - bell_settle) is rewritten in place and shown again,
    because the period changed and is ready again."""
    import timesheet_review
    from models import HrEntity
    em = (email or "").strip().lower()
    emp = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em).first()
    company = (emp.company if emp else "") or ""
    hr = timesheet_review.hr_of(db, em)
    if not company or not hr:
        return
    ref = payroll_ready_ref(company, start, end)
    existing = (db.query(NexusNotification)
                .filter(NexusNotification.ref_id == ref, NexusNotification.recipient == hr)
                .order_by(NexusNotification.created_at.desc()).first())
    if existing is not None and not existing.actioned:
        return
    people = _period_people(db, company, start, end, is_fixed)
    people.add(em)
    done = _period_finalized(db, start, end)
    done.add(em)           # the row just added is not flushed yet
    if people - done:
        return
    sick = vac = 0
    for p in people:
        try:
            t = (_fixed_card(db, p, start) if _pay_type(db, p) == "fixed" else _compute_timecard(db, p, start, end)).get("totals", {})
        except Exception:  # noqa: BLE001 - a card that will not read just leaves its hours out
            continue
        sick += int(t.get("sickMin") or 0) + int(t.get("personalMin") or 0)
        vac += int(t.get("vacationMin") or 0)
    ent = db.query(HrEntity).filter(HrEntity.id == company).first()
    name = (ent.name if ent else "") or "Your company"
    leave = (f" Leave in it: {sick / 60:g} h sick, {vac / 60:g} h vacation - enter it against each person's "
             f"balance in QuickBooks." if (sick or vac) else " No sick or vacation hours in it.")
    body = (f"All {len(people)} time sheet{'s' if len(people) != 1 else ''} for {name}, {_us_span(start, end)}, "
            f"are finalized. Download the QuickBooks IIF from People > Time > Payroll.{leave}")
    action = {"view": "hr", "sub": "hr-time", "start": start, "payType": "fixed" if is_fixed else "hourly"}
    if existing is None:
        _hr_notify(db, hr, PAYROLL_READY_TITLE, body, ref_id=ref, priority=1, action=action)
        return
    # Ready again after it was settled: the same row, asking again.
    existing.title, existing.body, existing.action = PAYROLL_READY_TITLE, body, json.dumps(action)
    existing.actioned, existing.priority, existing.read_by = False, 1, ""
    existing.closed_by = ",".join(x for x in (existing.closed_by or "").split(",") if x and x != hr)
    existing.created_at = datetime.now(timezone.utc).isoformat()
    try:
        import push
        push.queue_bell(db, existing)
    except Exception as e:  # noqa: BLE001 - never let push break the bell
        print(f"[payroll-ready] push skipped: {e}")


def settle_payroll_ready(db: Session, email: str, start: str, end: str) -> int:
    """An Unlock (or any revoked finalization) makes the employee's company's
    period not ready: its "Payroll Ready to Export" notice is settled
    (bell_settle - kept in the bell's Closed list, never deleted). Finalizing
    the last card again rings it again (_notify_period_ready)."""
    import bell_settle
    em = (email or "").strip().lower()
    emp = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em).first()
    company = (emp.company if emp else "") or ""
    if not company or not start or not end:
        return 0
    return bell_settle.settle(db, ref_id=payroll_ready_ref(company, start, end),
                              title_prefixes=(PAYROLL_READY_TITLE,))


@router.post("/unfinalize")
def unfinalize_timecard(body: FinalizeIn, user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """HR / Global Admin unlocks a finalized period to correct it (Neil, Oct
    22 2026: "HR should always be able to unlock and modify ... supervisor
    shouldn't be the one making a change like that"). timesheet_review.is_hr
    is the gate - the company's HR contact, an administrator or the Full HR
    grant, never on their own card. The reason is required and printed in the
    approval log; the employee signs the corrected card again
    (timesheet_review.start_correction)."""
    import timesheet_review as _tsr
    email = body.email.strip().lower()
    if not _tsr.is_hr(db, user["email"], email):
        raise HTTPException(403, "Only HR or a Super Administrator can unlock a finalized time sheet.")
    reason = (body.reason or "").strip()
    if len(reason) < 5:
        raise HTTPException(422, "Give a reason of at least 5 characters - it is logged on the time sheet.")
    _lock_time_sheet(db, email)
    row = (db.query(TimeApproval)
           .filter(TimeApproval.employee_email == email, TimeApproval.revoked == 0,
                   TimeApproval.kind == "final",
                   TimeApproval.period_start == body.start,
                   TimeApproval.period_end == body.end).first())
    if not row:
        raise HTTPException(404, "No finalization found for this period")
    # What was signed and locked, read while it still is: Re-lock compares with it.
    locked = _tsr.pay_figures(db, email, body.start, body.end, row)
    row.revoked = 1
    row.revoked_by = user["email"]
    # The period is not ready to export any more: its "Payroll Ready to
    # Export" notice is settled; finalizing again rings it again.
    settle_payroll_ready(db, email, body.start, body.end)
    # Its leave rows go with it; finalizing again writes them afresh.
    import leave_balances
    leave_balances.remove_period(db, row.id)
    from routers import contractor_invoices
    contractor_invoices.void_for_final(db, row.id)   # its draft invoice goes; a sent one stays
    import salary_advance
    salary_advance.on_unfinalize(db, row.id, user["email"])   # its repayments are taken again at the next finalize
    # The review is HR's to correct until the employee signs again (or the
    # corrected card is accepted after the wait) - never back to the manager.
    _tsr.start_correction(db, email, body.start, body.end, user["email"], reason[:500], locked=locked)
    db.commit()
    return {"unfinalized": True}


def _display_name(db: Session, email: str) -> str:
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == (email or "").lower()).first()
    if emp and (emp.first_name or emp.last_name):
        return f"{emp.first_name or ''} {emp.last_name or ''}".strip()
    return (email or "").split("@")[0].replace(".", " ").title()


def _team_alert_recipients(db: Session, employee_email: str, actor_email: str = "",
                           owners_as_fallback: bool = False) -> list[str]:
    """Who hears about one person's time and leave (Pranshu, Sep 25): THEIR
    manager plus the Global Admins (role 'owner') - nobody else. These used to
    broadcast (recipient='') whenever the manager was the actor or no manager
    was on file, and a broadcast reaches EVERY manager-level account, so one
    team's leave and timecard edits landed on unrelated managers' home
    screens. Never the actor (they already know), never the employee
    themself (their own copy, if any, is sent separately).

    The HR contact of the employee's company hears too (Charmi, Sep 25: a punch
    change or time-off request goes "to the appropriate manager of that person,
    and HR" - the manager acts, HR steps in when the manager has not). That is
    one named person per company (People -> Companies), not an HR broadcast."""
    from models import HrEntity
    employee_email = (employee_email or "").strip().lower()
    actor_email = (actor_email or "").strip().lower()
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == employee_email).first()
    out = []
    mgr = (emp.manager_email or "").strip().lower() if emp else ""
    if mgr:
        out.append(mgr)
    company = (getattr(emp, "company", "") or "") if emp else ""
    ent = db.query(HrEntity).filter(HrEntity.id == company).first() if company else None
    hr = ((ent.hr_contact_email if ent else "") or "").strip().lower()
    if hr and hr not in out:
        out.append(hr)
    # A NEW REQUEST (time off, a shift swap / offer / open-shift ask) goes to
    # the people who decide it - the manager, else the HR contact; the Global
    # Admins hear only when there is neither (Oct 2, Shifts QA B4-34: every
    # owner was bell-ed on every request). Oversight alerts (a timecard edit
    # by the manager themself) keep reaching the owners.
    # "Nobody else" is judged after the person who acted is taken out: a
    # manager editing their own report's card, with no HR contact on file,
    # still has to reach someone (the Aug 11 oversight rule).
    others = [e for e in out if e not in (actor_email, employee_email)]
    if not owners_as_fallback or not others:
        for r in db.query(NexusRole).filter(NexusRole.role == "owner").all():
            e = (r.email or "").strip().lower()
            if e and e not in out:
                out.append(e)
    return [e for e in out if e not in (actor_email, employee_email)]


def _notify_team_alert(db: Session, *, employee_email: str, actor_email: str, title: str,
                       body: str, ref_id: str = "", action: Optional[dict] = None,
                       requested_by: str = "", priority: int = 0, owners_as_fallback: bool = False,
                       extra_recipients=()) -> None:
    """One targeted bell row per recipient of _team_alert_recipients - never a
    broadcast. priority=1 = the bar across the top until acted on.
    `extra_recipients`: named people who also hear (never the actor or the
    employee, never twice)."""
    now = _now_iso()
    company = notification_company(db, employee_email, actor_email)
    recipients = _team_alert_recipients(db, employee_email, actor_email, owners_as_fallback=owners_as_fallback)
    skip = {(actor_email or "").strip().lower(), (employee_email or "").strip().lower()}
    for e in extra_recipients or ():
        e = (e or "").strip().lower()
        if e and e not in skip and e not in recipients:
            recipients.append(e)
    for recipient in recipients:
        db.add(NexusNotification(
            id=str(uuid.uuid4()), type="custom_alert", recipient=recipient,
            title=title, body=body, ref_id=ref_id, item_name="",
            requested_by=requested_by or actor_email,
            action=json.dumps(action) if action else "",
            actioned=False, read_by="", company=company, created_at=now, priority=1 if priority else 0))


def _timecard_action(db: Session, employee_email: str, local_date: str) -> dict:
    """Where a timecard notice's Open goes: THAT person's timecard, on the pay
    period holding the punch (the month for fixed salary) - the same link
    timesheet_review._notify builds. A bare {"view": "hr", "sub": "hr-time"}
    landed on People > Time with whoever was first in the list (Oct 1)."""
    em = (employee_email or "").strip().lower()
    action = {"view": "hr", "sub": "hr-time", "timecard": em}
    try:
        pay_type = _pay_type(db, em)
        start = _period_of(db, em, local_date)[0]
    except (ValueError, TypeError):
        return action   # no usable date: the person's card, current period
    action.update(start=start, payType=pay_type)
    return action


def _timecard_url(db: Session, employee_email: str, local_date: str) -> str:
    """The email form of _timecard_action: People > Time with that person's
    card open on the period holding the punch (TimeAdmin reads
    ?timecard=<email>&start=<date>&type=<pay type> on mount)."""
    from urllib.parse import urlencode
    from app_url import app_url
    a = _timecard_action(db, employee_email, local_date)
    q = {"timecard": a.get("timecard", "")}
    if a.get("start"):
        q.update(start=a["start"], type=a.get("payType", ""))
    return f"{app_url()}/hr/hr-time?{urlencode(q)}"


def _notify_timecard_change(db: Session, *, employee_email: str, actor_email: str,
                            body: str, ref_id: str = "", local_date: str = "") -> None:
    """Oversight for DIRECT timecard edits (Visesh, Aug 11): a punch changed
    without going through a request/approval must still be seen by someone
    OTHER than the person who changed it - the employee's manager and their
    company's HR contact.

    Global Admins hear only about their OWN direct reports (as the manager),
    or when there is no one else to tell (Neil, Oct 14 2026: "Global admins
    should not get a copy of every timecard edit, only their direct
    reports"). And ONE notice per person per day per recipient, growing with
    each edit (notify_rollup), not one per punch - ten fixes used to be ten
    notices for every overseer."""
    from notify_rollup import upsert_rollup
    em = (employee_email or "").strip().lower()
    key = f"tc-edit:{em}:{local_date or ''}"
    title = f"Time Sheet Edited - {_display_name(db, em)}"
    action = _timecard_action(db, employee_email, local_date)
    company = notification_company(db, employee_email, actor_email)
    for recipient in _team_alert_recipients(db, employee_email, actor_email, owners_as_fallback=True):
        upsert_rollup(db, recipient=recipient, key=key, title=title, line=body, action=action,
                      company=company, requested_by=actor_email)


def _tell_employee_timecard(db: Session, employee_email: str, local_date: str, line: str) -> None:
    """The employee's side of a direct edit: one "Your timecard was changed"
    notice per day, growing with each change, not one per punch."""
    from notify_rollup import upsert_rollup
    em = (employee_email or "").strip().lower()
    upsert_rollup(db, recipient=em, key=f"tc-you:{em}:{local_date or ''}", title="Your Time Sheet Was Changed",
                  line=line, action={"view": "timeclock", "sub": "timecard"},
                  company=notification_company(db, em))


@router.patch("/punches/{punch_id}")
def adjust_punch(punch_id: str, body: PunchAdjust,
                 user: dict = Depends(require_team_write), db: Session = Depends(get_db)):
    _lock_time_sheet(db, db.query(TimePunch.employee_email).filter(TimePunch.id == punch_id).scalar() or "")
    row = db.query(TimePunch).filter(TimePunch.id == punch_id).first()
    if not row:
        raise HTTPException(404, "Punch not found")
    scope = _visible_emails(db, user)
    if scope is not None and row.employee_email not in scope:
        raise HTTPException(403, "You can only adjust your own team's punches.")
    _refuse_own_time(user, row.employee_email, _OWN_EDIT)
    _days = _time_days(db, row.employee_email, row.at, row.local_date, row.tz_offset_min or 0)
    if body.at is not None:
        t = _parse_iso(body.at)
        if t is None:
            raise HTTPException(400, "at must be an ISO timestamp")
        _refuse_future(t)
        _new_day = _local_date(body.at[:19], row.tz_offset_min or 0)
        # The day the punch LANDS on is locked the same way as the day it
        # leaves (Oct 16): an overnight clock-out moved back across a
        # period boundary could land inside a finalized or signing period.
        _days = sorted({*_days, *_time_days(db, row.employee_email, body.at[:19], _new_day, row.tz_offset_min or 0)})
    _guard_time_days(db, row.employee_email, _days, user["email"])
    _sick = _open_sick(db, row.employee_email, row.local_date)
    _was_at = row.at or ""
    if body.at is not None:
        _guard_punch_order(db, row.employee_email, kind=row.kind, at=body.at, punch_id=row.id,
                           local_date=_new_day)
        _guard_break_counts(db, row.employee_email, kind=row.kind, at=body.at, punch_id=row.id,
                            local_date=_new_day, tz_offset_min=row.tz_offset_min or 0)
        if not row.original_at:            # freeze the original exactly once
            row.original_at = row.at
        row.at = body.at[:19]
        row.local_date = _new_day
    if body.work_site_id is not None:
        # Reassign the punch's location to a curated work site (manager correction).
        wsid = body.work_site_id.strip()
        # site_set_by: the timecard keeps this instead of re-judging the GPS.
        row.site_set_by = user["email"]
        if not wsid:
            row.work_site_id, row.work_site_name, row.geo_status = "", "", "no_location"
        else:
            site = db.query(HrWorkSite).filter(HrWorkSite.id == wsid).first()
            if not site:
                raise HTTPException(404, "Location not found")
            # A manager asserting the site counts as on-site (in_fence), distance 0.
            row.work_site_id, row.work_site_name = site.id, site.name or ""
            row.geo_status, row.distance_m = "in_fence", 0
    if body.category is not None:
        row.category = body.category.strip()[:80]
    if body.note is not None:
        row.note = body.note.strip()[:300]
    if body.void is not None:
        row.voided = 1 if body.void else 0
    row.adjusted_by = user["email"]
    row.adjusted_at = _now_iso()
    if body.adjust_note:
        row.adjust_note = body.adjust_note.strip()[:300]
    db.flush()
    _guard_sick_left(db, row.employee_email, row.local_date, _sick)
    if body.void or row.at[:16] != _was_at[:16]:
        from routers import shift_breaks
        shift_breaks.overtaken(db, row, user["email"], row.adjusted_at)
    # Tell the employee their timecard was changed on their behalf - transparency,
    # and symmetric with the employee-edit -> approver flow. Skip a manager editing
    # their own punch (no self-notification).
    if row.employee_email != user["email"]:
        _tell_employee_timecard(db, row.employee_email, row.local_date,
                                f"Your {row.kind.replace('_', ' ')} punch on {_us_day(row.local_date)} was corrected by a manager"
                                + (f": {body.adjust_note.strip()[:200]}" if body.adjust_note else "."))
    # And the oversight side (Visesh, Aug 11): the approver/HR/global admins
    # hear about EVERY direct edit, not just the person it happened to.
    what = "voided" if body.void else ("restored" if body.void is not None else "edited")
    _notify_timecard_change(
        db, employee_email=row.employee_email, actor_email=user["email"],
        local_date=row.local_date,
        body=f"{_display_name(db, user['email'])} {what} {_display_name(db, row.employee_email)}'s "
             f"{row.kind.replace('_', ' ')} punch on {_us_day(row.local_date)}"
             + (f": {body.adjust_note.strip()[:200]}" if body.adjust_note else "."),
        ref_id=row.id)
    db.commit()
    return _serialize(row)


def _refuse_future(t: datetime) -> None:
    """A future punch becomes the "last punch" (state = max(at)) and jams the
    person's clock until that moment passes - the employee routes refuse it,
    and a 5 PM clock-out added at 10 AM did the same from here (Oct 26)."""
    if (t if t.tzinfo else t.replace(tzinfo=timezone.utc)) > datetime.now(timezone.utc) + timedelta(minutes=5):
        raise HTTPException(400, "A punch can't be in the future.")


class SplitLeaveIn(BaseModel):
    first: str          # Sick | Vacation | Personal
    first_min: int
    second: str


def _clear_of_out(at: str, others: list) -> str:
    """A clock-in at the very second a clock-out sits goes one second after
    it. Punches are ordered by time alone, so with the same time the in could
    be read before the out: the day lost its hours, or the fix was refused
    (Charmi, 12/01/2026 - Sick 9-11 then Vacation 11-5). Seconds never reach
    the hours shown or paid."""
    t = _parse_iso((at or "")[:19])
    taken = {(a or "")[:19] for k, a in others if k == "out"}
    if t is None or t.strftime("%Y-%m-%dT%H:%M:%S") not in taken:
        return at
    return (t + timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%S")


def _punches_near(db: Session, email: str, local_date: str) -> list:
    d = date.fromisoformat(local_date[:10])
    return [(p.kind, p.at) for p in _live_punches(db, email, (d - timedelta(days=1)).isoformat(),
                                                  (d + timedelta(days=1)).isoformat())]


@router.post("/punches/{punch_id}/split-leave")
def split_leave(punch_id: str, body: SplitLeaveIn,
                user: dict = Depends(require_team_write), db: Session = Depends(get_db)):
    """One paid-leave block into two kinds of leave - Sick for what is left of
    it, Vacation for the rest (Charmi, 12/01/2026). Both or neither."""
    _lock_time_sheet(db, db.query(TimePunch.employee_email).filter(TimePunch.id == punch_id).scalar() or "")
    row = db.query(TimePunch).filter(TimePunch.id == punch_id, TimePunch.voided == 0).with_for_update().first()
    if not row or row.kind != "in":
        raise HTTPException(404, "Punch not found")
    scope = _visible_emails(db, user)
    if scope is not None and row.employee_email not in scope:
        raise HTTPException(403, "You can only adjust your own team's punches.")
    _refuse_own_time(user, row.employee_email, _OWN_EDIT)
    first, second = (body.first or "").strip(), (body.second or "").strip()
    if not all(x in ("Sick", "Vacation", "Personal") for x in (first, second)) or first == second:
        raise HTTPException(400, "Pick two different types: Sick, Vacation or Personal.")
    if not _leave_class(row.category):
        raise HTTPException(400, "Only Sick, Vacation or Personal time can be split this way.")
    _, nxt = _punch_neighbors(db, row.employee_email, row.at)
    if nxt is None or nxt.kind != "out":
        raise HTTPException(400, "This time has no clock-out right after it, so it can't be split.")
    t0, t1 = _parse_iso(row.at[:19]), _parse_iso(nxt.at[:19])
    total = (t1 - t0).total_seconds() / 60
    if not 0 < body.first_min < total:
        raise HTTPException(400, "The first part has to be shorter than the whole time.")
    cut = t0 + timedelta(minutes=body.first_min)
    _guard_not_finalized(db, row.employee_email, row.local_date)
    _guard_review(db, row.employee_email, row.local_date, user["email"])
    _sick = _open_sick(db, row.employee_email, row.local_date)
    now, was = _now_iso(), row.category
    cut_at = cut.strftime("%Y-%m-%dT%H:%M:%S")
    said = f"Split by {_display_name(db, user['email'])}: {was} into {first} and {second}."
    row.category = first
    row.adjusted_by, row.adjusted_at = user["email"], now
    row.adjust_note = (f"{row.adjust_note} {said}" if row.adjust_note else said)[:300]
    for kind, at, cat in (("out", cut_at, ""), ("in", _clear_of_out(cut_at, [("out", cut_at)]), second)):
        db.add(TimePunch(id=str(uuid.uuid4()), employee_email=row.employee_email, kind=kind, at=at,
                         local_date=_local_date(at, row.tz_offset_min or 0), tz_offset_min=row.tz_offset_min or 0,
                         geo_status="no_location", source="manual", category=cat, adjust_note=said,
                         created_by=user["email"], created_at=now))
    db.flush()
    _guard_sick_left(db, row.employee_email, row.local_date, _sick)
    _tell_employee_timecard(db, row.employee_email, row.local_date,
                            f"Your {was} time on {_us_day(row.local_date)} was split into {first} and {second}.")
    _notify_timecard_change(
        db, employee_email=row.employee_email, actor_email=user["email"], local_date=row.local_date,
        body=f"{_display_name(db, user['email'])} split {_display_name(db, row.employee_email)}'s {was} time on "
             f"{_us_day(row.local_date)} into {first} and {second}.", ref_id=row.id)
    db.commit()
    return _serialize(row)


class ManagerPunchIn(BaseModel):
    employee_email: str
    kind: str
    at: str
    tz_offset_min: Optional[int] = 0
    note: Optional[str] = ""
    category: Optional[str] = ""   # job category / leave type on an in-punch ("Sick Day", "Vacation", "Personal")


@router.post("/punches")
def manager_add_punch(body: ManagerPunchIn, user: dict = Depends(require_team_write),
                      db: Session = Depends(get_db)):
    if body.kind not in KINDS:
        raise HTTPException(400, f"kind must be one of {KINDS}")
    _at = _parse_iso(body.at)
    if _at is None:
        raise HTTPException(400, "at must be an ISO timestamp")
    scope = _visible_emails(db, user)
    if scope is not None and body.employee_email.strip().lower() not in scope:
        raise HTTPException(403, "You can only add punches for your own team.")
    _refuse_own_time(user, body.employee_email, _OWN_EDIT)
    _refuse_future(_at)
    _em = body.employee_email.strip().lower()
    _lock_time_sheet(db, _em)
    if body.kind == "in":
        body.at = _clear_of_out(body.at, _punches_near(db, _em, _local_date(body.at, body.tz_offset_min or 0)))
    _guard_time_days(db, _em, _time_days(db, _em, body.at, _local_date(body.at, body.tz_offset_min or 0), body.tz_offset_min or 0),
                     user["email"])
    _guard_punch_order(db, body.employee_email.strip().lower(), kind=body.kind, at=body.at,
                       local_date=_local_date(body.at, body.tz_offset_min or 0))
    _guard_break_counts(db, body.employee_email.strip().lower(), kind=body.kind, at=body.at,
                        local_date=_local_date(body.at, body.tz_offset_min or 0), tz_offset_min=body.tz_offset_min or 0)
    now = _now_iso()
    row = TimePunch(id=str(uuid.uuid4()), employee_email=body.employee_email.strip().lower(),
                    kind=body.kind, at=body.at[:19],
                    local_date=_local_date(body.at, body.tz_offset_min or 0),
                    tz_offset_min=body.tz_offset_min or 0, geo_status="no_location",
                    note=(body.note or "").strip()[:300], source="manual",
                    category=(body.category or "").strip()[:80] if body.kind == "in" else "",
                    created_by=user["email"], created_at=now)
    _sick = _open_sick(db, row.employee_email, row.local_date)
    db.add(row)
    db.flush()
    _guard_sick_left(db, row.employee_email, row.local_date, _sick)
    # Same transparency pair as adjust_punch (Visesh, Aug 11): the employee
    # learns a punch appeared on their card, and the approver/HR/global admins
    # learn who put it there.
    if row.employee_email != user["email"]:
        _tell_employee_timecard(db, row.employee_email, row.local_date,
                                f"A {row.kind.replace('_', ' ')} punch on {_us_day(row.local_date)} was added by a manager.")
    _notify_timecard_change(
        db, employee_email=row.employee_email, actor_email=user["email"],
        local_date=row.local_date,
        body=f"{_display_name(db, user['email'])} added a {row.kind.replace('_', ' ')} punch on "
             f"{_us_day(row.local_date)} to {_display_name(db, row.employee_email)}'s time sheet"
             + (f": {(body.note or '').strip()[:200]}" if (body.note or "").strip() else "."),
        ref_id=row.id)
    db.commit()
    return _serialize(row)


@router.get("/export.csv")
def export_csv(start: str = "", end: str = "", mode: str = "summary",
               user: dict = Depends(require_team_read_pay),
               _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    """Payroll export file (incl. $ pay columns) - requires a fresh step-up MFA
    (require_stepup). Summary Totals (one row per employee-day) or All Punch
    Details. Exact times, no rounding."""
    buf = io.StringIO()
    w = csv.writer(buf)
    scope = _visible_emails(db, user)
    rows = _team_rows(db, start, end, only_emails=scope)
    if mode == "punches":
        w.writerow(["Employee", "Email", "Local Date", "Kind", "Time (UTC)", "Original Time",
                    "Geofence", "Site", "Distance (m)", "Accuracy (m)", "Source", "Note",
                    "Adjusted By", "Voided"])
        q = db.query(TimePunch)
        if scope is not None:
            q = q.filter(TimePunch.employee_email.in_(scope))
        if start:
            q = q.filter(TimePunch.local_date >= start)
        if end:
            q = q.filter(TimePunch.local_date <= end)
        names = {r["email"]: r["name"] for r in rows}
        for p in q.order_by(TimePunch.employee_email, TimePunch.at).all():
            w.writerow([names.get(p.employee_email, p.employee_email), p.employee_email,
                        p.local_date, p.kind, p.at, p.original_at or "",
                        p.geo_status, p.work_site_name or "", p.distance_m or 0,
                        p.accuracy_m or 0, p.source, p.note or "",
                        p.adjusted_by or "", "yes" if p.voided else ""])
    else:
        approved = {a.employee_email for a in db.query(TimeApproval)
                    .filter(TimeApproval.period_start == start, TimeApproval.period_end == end,
                            TimeApproval.revoked == 0).all()}
        # Per-day approvals: date column shows yes/no; the TOTAL row is "yes"
        # only when the whole range is signed off (legacy range row OR every
        # worked day individually approved).
        day_ok = {(a.employee_email, a.period_start) for a in db.query(TimeApproval)
                  .filter(TimeApproval.revoked == 0,
                          TimeApproval.period_start == TimeApproval.period_end,
                          TimeApproval.period_start >= (start or "0"),
                          TimeApproval.period_end <= (end or "9")).all()}
        # Use the overtime engine (respects each person's ca/federal/none rule)
        # for the reg/OT/DT split + pay; first-in/last-out/flags come from the
        # day summary already loaded.
        cards = {r["email"]: _compute_timecard(db, r["email"], start, end) for r in rows}
        # Shift differential / call-back columns (pay_premiums.py) are added at
        # the END, and only when a card in the file carries them - while every
        # company has them off the file is exactly what it always was.
        prem = any("diffPay" in c["totals"] for c in cards.values())
        # CA meal / rest premiums (ca_breaks.py): four more columns at the END,
        # only when someone in the file has one - every other file is unchanged.
        ca_prem = any((c["totals"].get("mealPremiumMin") or c["totals"].get("restPremiumMin")) for c in cards.values())

        # Salary advance repayments (salary_advance.py, Oct 27): two more
        # columns at the very END - the deduction and the net paid out - only
        # when someone in the file has one. Total Pay stays the gross.
        adv = any("advanceRepayment" in c["totals"] for c in cards.values())

        def _acols(x: dict, total: bool) -> list:
            if not adv:
                return []
            if not total or "advanceRepayment" not in x:
                return ["", ""]
            return [f"{x['advanceRepayment']:z.2f}", f"{x['netPay']:z.2f}"]

        def _pcols(x: dict) -> list:
            if not ca_prem:
                return []
            return [f"{x.get('mealPremiumMin', 0) / 60:z.2f}", f"{x.get('mealPremiumPay', 0):z.2f}",
                    f"{x.get('restPremiumMin', 0) / 60:z.2f}", f"{x.get('restPremiumPay', 0):z.2f}"]
        w.writerow(["Employee", "Email", "Date", "First In", "Last Out",
                    "Worked Hours", "Regular Hours", "OT Hours (1.5x)", "DT Hours (2x)",
                    "Sick Hours", "Vacation Hours", "Personal Hours",
                    "Break Minutes", "Flags", "OT Rule", "Rate $/hr",
                    "Regular Pay", "OT Pay", "DT Pay", "Sick Pay", "Vacation Pay", "Personal Pay",
                    "Total Pay", "Approved"]
                   + (["Shift Differential Hours", "Shift Differential Pay", "Call-Back Hours", "Call-Back Pay"]
                      if prem else [])
                   + (["Meal Premium Hours", "Meal Premium Pay", "Rest Premium Hours", "Rest Premium Pay"] if ca_prem else [])
                   + (["Salary Advance Repayment", "Net Pay"] if adv else []))
        for r in rows:
            card = cards[r["email"]]
            cday = {d["date"]: d for d in card["days"]}
            T = card["totals"]
            rate = card["rate"]
            # First In / Last Out on the clock they were punched on (12/31/2026: they
            # printed in UTC beside the local date).
            tz_at = {p["at"]: p["tzOffsetMin"] for dd in r["days"].values() for p in dd["punches"]}
            for day_key in sorted(r["days"]):
                d = r["days"][day_key]
                cd = cday.get(day_key, {})
                w.writerow([r["name"], r["email"], day_key,
                            _us_time(d["firstIn"], tz_at.get(d["firstIn"], 0)),
                            _us_time(d["lastOut"], tz_at.get(d["lastOut"], 0)),
                            f"{cd.get('workedMin', d['workedMin']) / 60:z.2f}",
                            f"{cd.get('regMin', 0) / 60:z.2f}", f"{cd.get('otMin', 0) / 60:z.2f}",
                            f"{cd.get('dtMin', 0) / 60:z.2f}",
                            f"{cd.get('sickMin', 0) / 60:z.2f}", f"{cd.get('vacationMin', 0) / 60:z.2f}",
                            f"{cd.get('personalMin', 0) / 60:z.2f}",
                            d["breakMin"],
                            " ".join(d["flags"]), "", "", "", "", "", "", "", "",
                            "yes" if (r["email"], day_key) in day_ok else ""]
                           + ([f"{cd.get('diffMin', 0) / 60:z.2f}", f"{cd.get('diffPay', 0):z.2f}",
                               f"{cd.get('callBackMin', 0) / 60:z.2f}", f"{cd.get('callBackPay', 0):z.2f}"] if prem else [])
                           + _pcols(cd) + _acols(cd, False))
            all_days_ok = bool(r["days"]) and all((r["email"], dt) in day_ok for dt in r["days"])
            w.writerow([r["name"], r["email"], "TOTAL", "", "",
                        f"{T['workedMin'] / 60:z.2f}", f"{T['regMin'] / 60:z.2f}",
                        f"{T['otMin'] / 60:z.2f}", f"{T['dtMin'] / 60:z.2f}",
                        f"{T.get('sickMin', 0) / 60:z.2f}", f"{T.get('vacationMin', 0) / 60:z.2f}",
                        f"{T.get('personalMin', 0) / 60:z.2f}",
                        T["breakMin"], "",
                        card["overtimeRule"], f"{rate:z.2f}",
                        f"{T['regPay']:z.2f}", f"{T['otPay']:z.2f}", f"{T['dtPay']:z.2f}",
                        f"{T.get('sickPay', 0):z.2f}", f"{T.get('vacationPay', 0):z.2f}",
                        f"{T.get('personalPay', 0):z.2f}", f"{T['totalPay']:z.2f}",
                        "yes" if (r["email"] in approved or all_days_ok) else "no"]
                       + ([f"{T.get('diffMin', 0) / 60:z.2f}", f"{T.get('diffPay', 0):z.2f}",
                           f"{T.get('callBackMin', 0) / 60:z.2f}", f"{T.get('callBackPay', 0):z.2f}"] if prem else [])
                       + _pcols(T) + _acols(T, True))
    buf.seek(0)
    fname = f"timeclock-{mode}-{start or 'all'}-to-{end or 'now'}.csv"
    return StreamingResponse(iter([buf.getvalue()]),
                             media_type="text/csv",
                             headers={"Content-Disposition": f"attachment; filename={fname}"})


def _export_scope(db: Session, user: dict, company: str = ""):
    """The caller's team scope (_visible_emails), narrowed to one company's
    people when `company` (an HrEntity id) is given - the Import Hub's company
    picker (Neil, 10/15)."""
    scope = _visible_emails(db, user)
    company = (company or "").strip()
    if not company:
        return scope
    co = {(e.work_email or "").lower() for e in db.query(NexusEmployee).filter(NexusEmployee.company == company).all() if e.work_email}
    return co if scope is None else set(scope) & co


def _approved_emails(db: Session, rows: list, start: str, end: str) -> set:
    """Who is approved for the period: a manager approval or HR finalization of
    the exact period, or every worked day approved one by one - the same rule as
    the summary CSV's Approved column. An employee's own signature alone is not
    an approval."""
    ok = {a.employee_email for a in db.query(TimeApproval)
          .filter(TimeApproval.period_start == start, TimeApproval.period_end == end,
                  TimeApproval.revoked == 0).all() if (a.kind or "manager") != "employee_sign"}
    day_ok = {(a.employee_email, a.period_start) for a in db.query(TimeApproval)
              .filter(TimeApproval.revoked == 0,
                      TimeApproval.period_start == TimeApproval.period_end,
                      TimeApproval.period_start >= (start or "0"),
                      TimeApproval.period_end <= (end or "9")).all() if (a.kind or "manager") != "employee_sign"}
    for r in rows:
        if r["days"] and all((r["email"], d) in day_ok for d in r["days"]):
            ok.add(r["email"])
    return ok


# The IIF's pay classes in row order: (timecard day minutes, payroll_codes class).
_IIF_PAY_CLASSES = (("regMin", "regular"), ("otMin", "overtime"), ("dtMin", "doubleTime"),
                    # A paid company holiday's hours (Oct 19). Hourly holidays
                    # are unpaid days off since Neil, 11/04/2026, so no hourly
                    # card carries holidayMin and no Holiday Pay row is written;
                    # the class stays for a card that ever carries it.
                    ("holidayMin", "holiday"),
                    ("sickMin", "sick"), ("vacationMin", "vacation"), ("personalMin", "personal"),
                    # Only on a day that has them (pay_premiums.py) - never while off.
                    ("diffMin", "shiftDifferential"), ("callBackMin", "callBack"),
                    # CA premiums: 1.00 h on the day at its own payroll item; a day
                    # without one has no such key, so no row (ca_breaks.py).
                    ("mealPremiumMin", "mealPremium"), ("restPremiumMin", "restPremium"))


@router.get("/export.iif")
def export_iif(start: str = "", end: str = "", company: str = "", email: str = "",
               approved_only: bool = False,
               finalized_only: bool = True, create_time: str = "",
               user: dict = Depends(require_team_read_pay),
               _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    """QuickBooks Desktop time import (IIF TIMEACT rows) - Charmi keys every
    employee's hours into QuickBooks by hand today; QuickBooks imports IIF, not
    CSV (Charmi, Aug 21). One row per employee per day per pay class, duration
    in decimal hours from the SAME engine as the timecard, so what QuickBooks
    imports is exactly what was approved. EMP must match the employee's name in
    QuickBooks; the payroll item names (Regular Pay / Overtime Pay / Double-time
    Pay / Holiday Pay / Sick Pay / Vacation Pay / Personal Pay by default, renamed per company
    under Payroll Export Codes - payroll_codes.py) must exist in QuickBooks or
    be mapped at import.
    `company` keeps one company's people; `approved_only` keeps the approved
    time sheets (_approved_emails) - both optional (Import Hub, Neil 10/15).
    `finalized_only` keeps the time cards signed and finalized for the period
    (Oct 16: the Payroll screen's per-company batch after the period closes).
    It is ON by default (Oct 19 audit: unapproved time went out); including
    unfinalized time takes an explicit `finalized_only=false`, and that file
    is named "-DRAFT" - a preview, not the import.
    COMPANYNAME is the export's company (payroll_codes.qb_company_name: HR's
    QuickBooks Company Name, else the company's name); a file spanning
    several companies keeps "Greens Global".
    `email` (Charmi, Teams 11/03/2026) keeps ONE person's time card - the
    Payroll screen's per-employee download; the person must be inside the
    caller's scope (and the company filter, when both are given).
    `create_time` (Charmi, 10/27 call item 02) is COMPANYCREATETIME: the
    number on the TIMERHDR line of a Timer Lists export from her QuickBooks
    company file, which QuickBooks' Timer Activities import checks the file
    against. Digits only. When it is absent the company's saved number
    (Payroll Export Codes - payroll_codes.qb_create_time) fills it, so the
    Payroll screen's download needs nothing typed; with neither, the file
    keeps the 0 it always carried."""
    scope = _export_scope(db, user, company)
    email_q = (email or "").strip().lower()
    if email_q:
        if scope is not None and email_q not in scope:
            raise HTTPException(404, "Person not found")
        scope = {email_q}
    rows = _team_rows(db, start, end, only_emails=scope)
    if approved_only:
        ok = _approved_emails(db, rows, start, end)
        rows = [r for r in rows if r["email"] in ok]
    if finalized_only:
        rows = [r for r in rows if _finalized_row(db, r["email"], start, end)]
    from auth import company_of_email_map
    co_of = company_of_email_map(db)
    co_ids = {(company or "").strip()} if (company or "").strip() else {
        co_of.get((r["email"] or "").lower(), "") for r in rows}
    qb_company = payroll_codes.qb_company_name(db, co_ids)

    def _mdy(ds: str) -> str:
        y, m, d = ds.split("-")
        return f"{int(m)}/{int(d)}/{y}"

    def _clean(s: str) -> str:
        return (s or "").replace("\t", " ").replace("\r", " ").replace("\n", " ").strip()

    created = payroll_codes.clean_create_time(create_time)
    # No number passed: the export's company's saved one (Payroll Export
    # Codes), so Charmi sets it once instead of typing it per download.
    created = created or payroll_codes.qb_create_time(db, co_ids) or "0"
    # QuickBooks Desktop 2022 and later have no Timer Activities import, only
    # File > Utilities > Import > IIF Files, which reads plain !TIMEACT rows
    # (Charmi, 11/12/2026, Accountant Desktop Plus 2024). The TIMERHDR lines
    # are only for a company that turned on the old Timer header (2021 and
    # earlier); a file spanning companies keeps them only if every one did.
    timer_on = payroll_codes.timer_header_reader(db)
    lines = []
    if co_ids and all(timer_on(c) for c in co_ids):
        lines += ["!TIMERHDR\tVER\tREL\tCOMPANYNAME\tIMPORTEDBEFORE\tFROMTIMER\tCOMPANYCREATETIME",
                  f"TIMERHDR\t8\t0\t{qb_company}\tN\tY\t{created}"]
    lines.append("!TIMEACT\tDATE\tJOB\tEMP\tITEM\tPITEM\tDURATION\tPROJ\tNOTE\tXFERTOPAYROLL\tBILLINGSTATUS")
    book = payroll_codes.codebook(db)
    no_job = payroll_codes.blank_job_reader(db)
    # EMP is the QuickBooks name: the person's name with their Employee Code in
    # brackets, no space - "Pat Smith(E-0005)" (Charmi, 11/13/2026, every
    # company file). A name QuickBooks does not have makes a NEW employee on
    # import. No code in Nexus = the name alone.
    emp_codes = {(e or "").lower(): (c or "").strip() for e, c in db.query(
        NexusEmployee.work_email, NexusEmployee.employee_code).all() if e}
    for r in rows:
        card = _compute_timecard(db, r["email"], start, end)
        name = _iif_emp(_clean(r["name"]), _clean(emp_codes.get((r["email"] or "").lower(), "")))
        # Leave Customer:Job Blank (Charmi, 11/06/2026): the company's QuickBooks
        # file has no customers for the work sites - JOB blank, not billable.
        blank_job = no_job(co_of.get((r["email"] or "").lower(), ""))
        # The payroll item names of the employee's company (defaults = the
        # names this file always carried; Payroll Export Codes, Oct 17).
        codes = book(co_of.get((r["email"] or "").lower(), ""))
        for d in card["days"]:
            # Billing dimension (Neil, Aug 25): if the whole day was worked at ONE
            # work site, put it in the JOB column (QuickBooks Customer:Job) and
            # mark the time billable. Split-site days stay blank in the IIF (the
            # payroll numbers are unchanged) - those are read off the By-location
            # report instead, since one day-total row can't be cleanly divided
            # across jobs without splitting the OT/DT computation.
            day_sites = {_seg_site(s)[1] for s in d.get("segments", []) if _seg_site(s)[0]}
            job = _clean(next(iter(day_sites))) if len(day_sites) == 1 and not blank_job else ""
            # Never billable (Charmi, 11/12/2026): QuickBooks refuses a billable
            # row without a service item ("Billable activities must have a
            # customer:job and service item" [3180]) and the file carries none.
            # The work site stays in JOB for job costing.
            billing = "0"
            for mins_key, pay_class in _IIF_PAY_CLASSES:
                mins = d.get(mins_key, 0)
                if mins <= 0:
                    continue
                pitem = _clean(codes[pay_class])
                # Holiday pay is a paid day off, not time at a job: no JOB, not billable.
                job_c, bill_c = ("", "0") if pay_class == "holiday" else (job, billing)
                # Hours:minutes, never decimals (Charmi, 11/12/2026): QuickBooks
                # adds the rows up and multiplies by the rate, so a decimal row
                # (7:10 -> 7.17) left the check a few cents off Nexus; 7:10 is
                # exact, the same as typing the hours into the paycheck.
                lines.append(f"TIMEACT\t{_mdy(d['date'])}\t{job_c}\t{name}\t\t{pitem}\t{_iif_hm(mins)}\t\t\tY\t{bill_c}")
    body = "\r\n".join(lines) + "\r\n"
    if finalized_only and not email_q and rows:
        _settle_exported(db, user, (company or "").strip(), start, end)
    # Time not yet finalized is a preview - named so nobody imports it by mistake.
    who = f"-{re.sub(r'[^A-Za-z0-9._-]', '', email_q.split('@')[0])}" if email_q else ""
    fname = f"timeclock-{start or 'all'}-to-{end or 'now'}{who}{'' if finalized_only else '-DRAFT'}.iif"
    return PlainTextResponse(body, media_type="application/octet-stream",
                             headers={"Content-Disposition": f"attachment; filename={fname}"})


def _settle_exported(db: Session, user: dict, company: str, start: str, end: str) -> None:
    """The company's whole finalized batch was downloaded as the QuickBooks
    IIF: its "Payroll Ready to Export" notice is settled (bell_settle). Only
    one company's file, of the exact period, from someone who sees every one
    of the company's people in it - a team-scoped or one-person file is not
    the export. Never fails the download."""
    if not company or not start or not end:
        return
    try:
        visible = _visible_emails(db, user)
        if visible is not None:
            people = (_period_people(db, company, start, end, False)
                      | _period_people(db, company, start, end, True)
                      | {(e or "").lower() for (e,) in db.query(TimeApproval.employee_email)
                         .join(NexusEmployee, func.lower(NexusEmployee.work_email) == func.lower(TimeApproval.employee_email))
                         .filter(NexusEmployee.company == company, TimeApproval.kind == "final",
                                 TimeApproval.revoked == 0, TimeApproval.period_start == start,
                                 TimeApproval.period_end == end).all()})
            if not people <= set(visible):
                return
        import bell_settle
        if bell_settle.settle(db, ref_id=payroll_ready_ref(company, start, end),
                              title_prefixes=(PAYROLL_READY_TITLE,)):
            db.commit()
    except Exception as e:  # noqa: BLE001 - the file still goes out
        db.rollback()
        print(f"[payroll-ready] export settle {company} {start}: {type(e).__name__}: {str(e)[:120]}")


def _iif_emp(name: str, code: str) -> str:
    """The IIF EMP: "Pat Smith(E-0005)", or the name alone with no code."""
    return f"{name}({code})" if code else name


def _iif_hm(mins) -> str:
    """The IIF DURATION as hours:minutes (8:00, 7:10, 0:29)."""
    m = int(round(float(mins or 0)))
    return f"{m // 60}:{m % 60:02d}"


@router.get("/export-hours")
def export_hours(start: str = "", end: str = "", company: str = "", approved_only: bool = False,
                 finalized_only: bool = False,
                 user: dict = Depends(require_team_read_pay),
                 _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    """The period's hours per hourly employee by pay class, off the SAME engine
    as the timecard and the IIF - for Accounting > Import Hub's Payroll Hours
    card (Neil, 10/15: "Payroll export to QB is not there"), which previews
    them, then downloads the QuickBooks IIF (export.iif with the same filters)
    or the Intacct statistical hours import built in the browser. Hours only,
    no pay; payroll/HR callers only (require_team_read_pay) behind step-up,
    like the other payroll files."""
    if not start or not end:
        raise HTTPException(400, "start and end are required")
    scope = _export_scope(db, user, company)
    rows = _team_rows(db, start, end, only_emails=scope)
    ok = _approved_emails(db, rows, start, end)
    emps = {(e.work_email or "").lower(): e for e in db.query(NexusEmployee).all() if e.work_email}
    out = []
    for r in rows:
        approved = r["email"] in ok
        if approved_only and not approved:
            continue
        # The same filter as export.iif's (Oct 19), so the preview is the file.
        # Every row says whether it is finalized (Charmi, 10/27 call item 02):
        # the screen loads everyone, names who is not finalized yet and offers
        # to include them, instead of a preview - and an IIF - with nobody in it.
        finalized = bool(_finalized_row(db, r["email"], start, end))
        if finalized_only and not finalized:
            continue
        _card = _compute_timecard(db, r["email"], start, end)
        t = _card["totals"]
        emp = emps.get(r["email"])
        def h(k, t=t):
            return round(float(t.get(k) or 0) / 60, 2)
        hours = {"regular": h("regMin"), "overtime": h("otMin"), "doubleTime": h("dtMin"),
                 "sick": h("sickMin"), "vacation": h("vacationMin"), "personal": h("personalMin")}
        # Paid company holiday hours (the IIF's Holiday Pay line) - only on a card that has any
        # (none for hourly since Neil, 11/04/2026: their holidays are unpaid days off).
        _hol = sum(int(d.get("holidayMin") or 0) for d in _card["days"])
        if _hol:
            hours["holiday"] = round(_hol / 60, 2)
        # Differential / call-back hours only when the card has any (never while off).
        if t.get("diffMin"):
            hours["shiftDifferential"] = h("diffMin")
        if t.get("callBackMin"):
            hours["callBack"] = h("callBackMin")
        # CA premiums (ca_breaks.py): only on a card that has one.
        for _k, _m in (("mealPremium", "mealPremiumMin"), ("restPremium", "restPremiumMin")):
            if t.get(_m):
                hours[_k] = h(_m)
        out.append({"email": r["email"], "name": r["name"], "approved": approved, "finalized": finalized,
                    "employeeCode": (emp.employee_code if emp else "") or "",
                    "department": (emp.department if emp else "") or "",
                    "company": (emp.company if emp else "") or "",
                    "hours": hours})
    return {"start": start, "end": end, "rows": out}


# The pay classes an Intacct payroll line is written for, in order, with the
# payroll-card total each one reads (hourly cards). A salaried card is one
# "Salary" line off totals.totalPay.
# The memo names the class by the employee's company's export code
# (card["payCodes"], payroll_codes.py), else the default.
_INTACCT_PAY_CLASSES = (("regPay", "regular", "regMin"), ("otPay", "overtime", "otMin"), ("dtPay", "doubleTime", "dtMin"),
                        ("holidayPay", "holiday", ""), ("sickPay", "sick", "sickMin"), ("vacationPay", "vacation", "vacationMin"),
                        ("personalPay", "personal", "personalMin"),
                        ("diffPay", "shiftDifferential", "diffMin"), ("callBackPay", "callBack", "callBackMin"),
                        ("mealPremiumPay", "mealPremium", "mealPremiumMin"), ("restPremiumPay", "restPremium", "restPremiumMin"))


def payroll_intacct_entries(cards: list[dict], *, start: str, end: str, journal: str, expense: str, clearing: str,
                            location: str, description: str = "", advances: str = "") -> list[dict]:
    """The period's payroll as ONE Intacct GL entry (intacct_gl layout): per
    employee, a debit to the wage expense account per pay class (the memo
    names the class and the hours, DEPT_ID the person's department,
    GLENTRY_EMPLOYEEID their employee code), and one credit to the payroll
    clearing account for their total. `cards` are payroll cards with `name`,
    `department`, `employeeId` and `payType` added, and optionally
    `payCodes` (the company's export codes, payroll_codes.codebook). Pure, so
    it is testable without punches.
    A salary advance repayment (totals.advanceRepayment, salary_advance.py)
    is not a wage: the wage lines stay gross, the repayment is a credit to
    the employee advances account (`advances`, blank for Intacct to ask) and
    the clearing credit is the net paid out."""
    lines = []

    def side(amount: float, debit_side: bool) -> dict:
        # A negative figure (a salaried month docked below zero) flips sides
        # rather than writing a negative amount, which Intacct refuses.
        if (amount >= 0) == debit_side:
            return {"debit": abs(amount), "credit": None}
        return {"debit": None, "credit": abs(amount)}

    for card in cards:
        t = card.get("totals") or {}
        name = card.get("name") or card.get("email") or ""
        dept = card.get("department") or ""
        emp_id = card.get("employeeId") or ""
        base = {"acct_no": expense, "location_id": location, "dept_id": dept, "source_entity": location, "employee_id": emp_id}
        total = 0.0
        if (card.get("payType") or t.get("payType")) == "fixed":
            amt = round(float(t.get("totalPay") or 0), 2)
            if amt:
                lines.append({**base, "memo": f"{name} - Salary", **side(amt, True)})
                total += amt
        else:
            codes = card.get("payCodes") or {}
            for key, pay_class, mins_key in _INTACCT_PAY_CLASSES:
                amt = round(float(t.get(key) or 0), 2)
                if not amt:
                    continue
                label = codes.get(pay_class) or payroll_codes.DEFAULTS[pay_class]
                hours = f" - {float(t.get(mins_key) or 0) / 60:z.2f} h" if mins_key else ""
                lines.append({**base, "memo": f"{name} - {label}{hours}", **side(amt, True)})
                total += amt
        total = round(total, 2)
        repay = round(float(t.get("advanceRepayment") or 0), 2)
        if repay:
            label = (card.get("payCodes") or {}).get("advanceRepayment") or payroll_codes.DEFAULTS["advanceRepayment"]
            lines.append({**base, "acct_no": advances, "memo": f"{name} - {label}", **side(repay, False)})
            total = round(total - repay, 2)
        if total:
            lines.append({**base, "acct_no": clearing, "memo": f"{name} - Payroll {_us_date(start)} to {_us_date(end)}", **side(total, False)})
    for i, line in enumerate(lines):
        line["line_no"] = i + 1
    if not lines:
        return []
    return [{"journal": journal, "date": end, "reference_no": "",
             "description": (description or f"Payroll {_us_date(start)} to {_us_date(end)}")[:80], "lines": lines}]


def _us_date(ds: str) -> str:
    s = (ds or "")[:10]
    return f"{s[5:7]}/{s[8:10]}/{s[0:4]}" if len(s) == 10 else s


@router.get("/export-intacct.csv")
def export_intacct(start: str = "", end: str = "", journal: str = "PYRJ", expense: str = "", clearing: str = "",
                   location: str = "", advances: str = "", user: dict = Depends(require_team_read_pay),
                   _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    """Intacct General Ledger import of the period's payroll by employee
    (Neil, 10/01: "payroll export from QB to Intacct employee"). Same column
    layout as the accounting app's bank import (intacct_gl.py), wages by pay
    class off the SAME engine as the timecard (hourly: _compute_timecard;
    salaried: _fixed_card anchored on `start`), department and location as
    dimensions. `expense` / `clearing` are the GL accounts, `location` the
    Intacct entity; blank ones are left blank for Intacct to ask."""
    import intacct_gl
    if not start or not end:
        raise HTTPException(400, "start and end are required")
    scope = _visible_emails(db, user)
    rows = _team_rows(db, start, end, only_emails=scope, include_fixed=True)
    emps = {(e.work_email or "").lower(): e for e in db.query(NexusEmployee).all() if e.work_email}
    book = payroll_codes.codebook(db)
    cards = []
    for r in rows:
        em = r["email"]
        fixed = _pay_type(db, em) == "fixed"
        card = _fixed_card(db, em, start) if fixed else _compute_timecard(db, em, start, end)
        emp = emps.get(em)
        card.update({"name": r["name"], "department": (emp.department if emp else "") or "",
                     "employeeId": (emp.employee_code if emp else "") or "", "payType": "fixed" if fixed else "hourly",
                     "payCodes": book((emp.company if emp else "") or "")})
        cards.append(card)
    entries = payroll_intacct_entries(cards, start=start, end=end, journal=(journal or "PYRJ").strip()[:20],
                                      expense=(expense or "").strip()[:40], clearing=(clearing or "").strip()[:40],
                                      location=(location or "").strip()[:40], advances=(advances or "").strip()[:40])
    body = intacct_gl.to_csv(entries)
    fname = f"Intacct GL Import - Payroll - {start} to {end}.csv"
    return PlainTextResponse(body, media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{fname}"'})


# ── Work-session screenshots (consent-based screen capture) ──────────────────
# The browser can only capture after the user explicitly picks their screen in
# the OS dialog, and it shows a persistent "sharing" indicator - transparency
# is enforced by the platform, which is also what monitoring law expects.

def _clocked_in(db: Session, email: str) -> bool:
    last = (db.query(TimePunch)
            .filter(TimePunch.employee_email == email, TimePunch.voided == 0)
            .order_by(TimePunch.at.desc()).first())
    return bool(last and last.kind != "out")


# ── Monitoring policy + per-shift consent (DISCLOSED design) ──────────────────
# The desktop agent captures screenshots/activity while clocked in. Two rules make
# that disclosed rather than covert: (1) the employee acknowledges a plain-language
# notice at clock-in (MonitoringConsent), enforced server-side; (2) HOW/how-often
# is a central admin policy (MonitoringPolicy) the agent fetches, not hidden constants.

# Versioned so re-acknowledgment is forced if the wording materially changes.
_MONITORING_TEXT_VERSION = "2026-12-07"
_MONITORING_NOTICE = (
    "While you are clocked in on this company device, Nexus records periodic "
    "screenshots, the title of your active window, the name of the website open in "
    "your browser (the site only - never the page or a search), and an overall "
    "activity level with any idle stretches (how much you're at the keyboard/mouse - "
    "never what you type). It also checks for input that repeats on a machine-regular "
    "beat. Idle time never changes your hours. Capture runs only during your shift and stops the moment "
    "you clock out. Clock in to start your shift and begin monitoring."
)


def _get_policy(db: Session, company_id: str = "") -> MonitoringPolicy:
    """One monitoring policy row per company (Sep 19) - company_id="" is the
    fallback row (the old singleton, id='default') for anyone with no company
    set. Auto-created with safe defaults on first read, same as before."""
    company_id = company_id or ""
    p = db.query(MonitoringPolicy).filter(MonitoringPolicy.company_id == company_id).first()
    if not p:
        p = MonitoringPolicy(id=str(uuid.uuid4()), company_id=company_id, updated_at=_now_iso())
        db.add(p); db.commit()
    return p


def _company_of(db: Session, email: str) -> str:
    row = db.query(NexusEmployee.company).filter(NexusEmployee.work_email == email).first()
    return (row[0] if row else "") or ""


def _ago_words(seconds) -> str:
    """'12 min ago' / '3 hr 20 min ago' / '1 day 4 hr ago' - never '1637 min ago'."""
    s = max(0, int(seconds or 0))
    m = s // 60
    if m < 60:
        return f"{m} min ago"
    h, m = divmod(m, 60)
    if h < 24:
        return f"{h} hr {m} min ago" if m else f"{h} hr ago"
    d, h = divmod(h, 24)
    return f"{d} day{'s' if d != 1 else ''} {h} hr ago" if h else f"{d} day{'s' if d != 1 else ''} ago"


def _policy_for_email(db: Session, email: str, cache: dict) -> MonitoringPolicy:
    """Per-request memo so a roster loop over many employees resolves each
    distinct COMPANY's policy once, not once per employee."""
    company_id = _company_of(db, email)
    if company_id not in cache:
        cache[company_id] = _get_policy(db, company_id)
    return cache[company_id]


def _policy_dict(p: MonitoringPolicy) -> dict:
    return {
        "enabled":         bool(p.enabled),
        "intervalMinutes": max(1, int(p.interval_minutes or 5)),
        "randomize":       bool(p.randomize),
        "trackScreens":    bool(p.track_screens),
        "trackWindows":    bool(p.track_windows),
        "trackInput":      bool(p.track_input),
        # Agent upgrade (Neil, 12/07/2026): sites by hostname, the idle prompt
        # and the two alert thresholds (agent_stretches.py). None on an old
        # row reads as the default.
        "trackSites":      bool(1 if p.track_sites is None else p.track_sites),
        "idlePromptMin":   int(10 if p.idle_prompt_min is None else p.idle_prompt_min),
        "idleAlertMin":    int(45 if p.idle_alert_min is None else p.idle_alert_min),
        "unusualAlertMin": int(30 if p.unusual_alert_min is None else p.unusual_alert_min),
    }


# The three Time Clock exemptions (monitoring_exempt, bod_exempt,
# time_tracking_exempt) are set on a role / access group in Settings > Access
# (Visesh, Oct 2) AND, since 12/01/2026 (Pranshu), on one person in People >
# Time & Scheduling - the same column name on nexus_employees. A person is
# exempt when their own flag or ANY group they belong to says so.
def own_exempt(db: Session, email: str, flag: str) -> bool:
    """True when the person's own record carries `flag` (People > Time & Scheduling)."""
    em = (email or "").strip().lower()
    return bool(em) and db.query(NexusEmployee.id).filter(
        func.lower(NexusEmployee.work_email) == em, getattr(NexusEmployee, flag) == 1).first() is not None


def exempt_via(db: Session, email: str, flag: str) -> str:
    """The name of the role / access group whose `flag` covers this person, or
    "". A job role is named in preference to a plain access group."""
    em = (email or "").strip().lower()
    if not em:
        return ""
    gids = [m.group_id for m in db.query(NexusGroupMember.group_id)
            .filter(func.lower(NexusGroupMember.email) == em).all()]
    if not gids:
        return ""
    rows = db.query(NexusGroup).filter(NexusGroup.id.in_(gids), getattr(NexusGroup, flag) == 1).all()
    if not rows:
        return ""
    rows.sort(key=lambda g: (0 if getattr(g, "is_job_role", 0) else 1, (g.name or "").lower()))
    return rows[0].name or "a role"


def _left_no_clock(db: Session, email: str = "") -> dict:
    """{email: role} for leavers whose role said No Time Clock when Offboard
    took them out of it: their last Time Sheet is still none (12/22/2026)."""
    import leaver_cleanup
    q = db.query(NexusEmployee.work_email, NexusEmployee.status, NexusEmployee.status_log).filter(
        NexusEmployee.status == "offboarded")
    if email:
        q = q.filter(func.lower(NexusEmployee.work_email) == email.strip().lower())
    held = {(em or "").strip().lower(): leaver_cleanup.access_held(st, log).get("noTimeClock") for em, st, log in q.all()}
    return {em: role for em, role in held.items() if em and role}


def _is_exempt(db: Session, email: str, flag: str) -> bool:
    return own_exempt(db, email, flag) or bool(exempt_via(db, email, flag))


EXEMPT_FLAGS = ("monitoring_exempt", "bod_exempt", "time_tracking_exempt")


def exempt_flags(db: Session, email: str) -> dict:
    """All three exemptions for one person, {flag: bool}, in at most three
    reads - what _is_exempt answers one flag at a time, in up to three reads
    each (12/07/2026: the clock's status asks for all three every 25 seconds
    from every open tab). The same rule: the person's own flag, or any role /
    access group they belong to that carries it."""
    out = {f: False for f in EXEMPT_FLAGS}
    em = (email or "").strip().lower()
    if not em:
        return out
    for row in (db.query(*[getattr(NexusEmployee, f) for f in EXEMPT_FLAGS])
                .filter(func.lower(NexusEmployee.work_email) == em).all()):
        for f, v in zip(EXEMPT_FLAGS, row):
            out[f] = out[f] or v == 1
    if all(out.values()):
        return out
    gids = [m.group_id for m in db.query(NexusGroupMember.group_id)
            .filter(func.lower(NexusGroupMember.email) == em).all()]
    if gids:
        for row in (db.query(*[getattr(NexusGroup, f) for f in EXEMPT_FLAGS])
                    .filter(NexusGroup.id.in_(gids)).all()):
            for f, v in zip(EXEMPT_FLAGS, row):
                out[f] = out[f] or v == 1
    return out


def _is_monitoring_exempt(db: Session, email: str) -> bool:
    """Leadership and the like: clock in without sharing a screen, never captured."""
    return _is_exempt(db, email, "monitoring_exempt")


def time_tracking_exempt_via(db: Session, email: str) -> str:
    """The role / access group that makes this person exempt from time tracking
    (no time clock, no timesheet), or "" - their own flag is not a group, so
    "" with is_time_tracking_exempt True means it is set on the person.
    payroll_rates.time_tracking_exempt is a legacy column and is no longer read."""
    return exempt_via(db, email, "time_tracking_exempt")


def is_time_tracking_exempt(db: Session, email: str) -> bool:
    """True when the person, or any group they belong to, is time-tracking exempt."""
    return _is_exempt(db, email, "time_tracking_exempt") or bool(email and _left_no_clock(db, email))


def time_tracking_exempt_emails(db: Session) -> set:
    """Every exempt person's email (lowercase), in three queries - for list views."""
    out = {(e.work_email or "").strip().lower() for e in db.query(NexusEmployee.work_email)
           .filter(NexusEmployee.time_tracking_exempt == 1).all() if e.work_email}
    gids = [g.id for g in db.query(NexusGroup.id).filter(NexusGroup.time_tracking_exempt == 1).all()]
    if gids:
        out |= {(m.email or "").strip().lower() for m in db.query(NexusGroupMember.email)
                .filter(NexusGroupMember.group_id.in_(gids)).all() if m.email}
    return out | set(_left_no_clock(db))


def _is_bod_exempt(db: Session, email: str) -> bool:
    """Skip the Beginning/End-of-day and break message prompts entirely (Neil,
    Aug 25: field workers who cannot type were blocked from clocking in)."""
    return _is_exempt(db, email, "bod_exempt")


_AGENT_FRESH_SEC = 180   # heartbeat is 60s; tolerate ~2 missed beats


def _agent_active_for(db: Session, email: str) -> bool:
    """True when a desktop agent is BOUND to this person's CURRENT session - the
    agent on the machine they clocked in from claimed the session through the
    localhost pairing handshake (active_email), so it is capturing THIS machine.

    Deliberately NOT keyed on enroll-time ownership (employee_email): a person who
    owns an agent PC but is working today on a DIFFERENT, agent-less computer was
    otherwise reported as covered, so the browser skipped its Chrome screen share
    and that machine went completely uncaptured (Visesh, Aug 26). Owning an agent
    somewhere is not the same as sitting at it. The browser now also probes the
    local agent directly (GET 127.0.0.1:47615/nexus/ping) to decide per machine;
    this is the server-side mirror, correct once the session is bound. When in
    doubt the browser shares - over-capturing is safe, a silent gap is not."""
    if not email:
        return False
    cutoff = (datetime.now(timezone.utc) - timedelta(seconds=_AGENT_FRESH_SEC)).strftime("%Y-%m-%dT%H:%M:%S")
    q = (db.query(AgentDevice.id)
         .filter(AgentDevice.revoked == 0,
                 AgentDevice.active_email == email,
                 AgentDevice.last_seen_at >= cutoff))
    return db.query(q.exists()).scalar()


def _has_monitoring_consent(db: Session, email: str, local_date: str) -> bool:
    return db.query(MonitoringConsent).filter(
        MonitoringConsent.employee_email == email,
        MonitoringConsent.local_date == local_date,
        MonitoringConsent.text_version == _MONITORING_TEXT_VERSION,
    ).first() is not None


def _store_shot(db: Session, email: str, blob: bytes, idle_sec: int, active_view: str, tz_offset_min: int,
                session_id: str = "", device_id: str = ""):
    if not blob or len(blob) > 2_000_000:
        raise HTTPException(400, "Screenshot missing or larger than 2 MB")
    now = _now_iso()
    path = f"timeclock/{email}/{_local_date(now, tz_offset_min)}/{now.replace(':', '-')}-{uuid.uuid4().hex[:6]}.jpg"
    up = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/{_SHOT_BUCKET}/{path}",
                    headers={**_storage_headers(), "Content-Type": "image/jpeg"},
                    content=blob, timeout=30)
    if not up.is_success:
        raise HTTPException(502, f"Storage upload failed: {up.text[:200]}")
    row = TimeScreenshot(id=str(uuid.uuid4()), employee_email=email, at=now,
                         local_date=_local_date(now, tz_offset_min), storage_path=path,
                         bucket=_SHOT_BUCKET, session_id=session_id or "", device_id=device_id or "",
                         idle_sec=max(0, int(idle_sec or 0)),
                         active_view=(active_view or "")[:120], created_at=now)
    db.add(row)
    db.commit()
    return row


@router.post("/screenshot")
def upload_screenshot(request: Request, file: UploadFile = File(...),
                      idle_sec: int = Form(0), active_view: str = Form(""),
                      tz_offset_min: int = Form(0),
                      user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    email = user["email"]
    if not _clocked_in(db, email):
        raise HTTPException(409, "Not clocked in - capture stops with the shift.")
    pol = _get_policy(db, _company_of(db, email))
    if not (pol.enabled and pol.track_screens):
        raise HTTPException(409, "Screen capture is disabled by policy.")
    if _is_monitoring_exempt(db, email):
        raise HTTPException(409, "You are exempt from screen monitoring.")
    row = _store_shot(db, email, file.file.read(), idle_sec, active_view, tz_offset_min)
    return {"ok": True, "id": row.id}


# ── Monitoring: consent + policy endpoints ────────────────────────────────────

class MonitoringConsentIn(BaseModel):
    text_version: str = ""
    tz_offset_min: Optional[int] = 0


@router.post("/monitoring/consent")
def record_monitoring_consent(body: MonitoringConsentIn, request: Request,
                              user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Employee acknowledges today's monitoring notice. Records ip/ua/version so
    the disclosure is provable. Idempotent per day+version."""
    email = user["email"]
    now = _now_iso()
    local_date = _local_date(now, body.tz_offset_min or 0)
    version = (body.text_version or _MONITORING_TEXT_VERSION).strip()
    if _has_monitoring_consent(db, email, local_date):
        return {"ok": True, "alreadyRecorded": True}
    ip, ua = _client_meta(request)
    db.add(MonitoringConsent(id=str(uuid.uuid4()), employee_email=email, local_date=local_date,
                             text_version=version, granted_at=now, ip=ip, user_agent=ua, created_at=now))
    db.commit()
    return {"ok": True}


@router.get("/monitoring/policy")
def get_monitoring_policy(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The CALLER's OWN effective policy (their company's) - any authenticated
    user (incl. the interactive agent using the employee's own token) may
    read it; it's cadence/toggles, not sensitive data. For an admin viewing/
    editing a SPECIFIC company's policy from Settings -> Company Setup, see
    the /monitoring/policy/{company_id} pair below instead."""
    return _policy_dict(_get_policy(db, _company_of(db, user["email"])))


class MonitoringPolicyIn(BaseModel):
    enabled:          Optional[bool] = None
    interval_minutes: Optional[int]  = None
    randomize:        Optional[bool] = None
    track_screens:    Optional[bool] = None
    track_windows:    Optional[bool] = None
    track_input:      Optional[bool] = None
    track_sites:       Optional[bool] = None
    idle_prompt_min:   Optional[int]  = None
    idle_alert_min:    Optional[int]  = None
    unusual_alert_min: Optional[int]  = None


def _tracking_companies(user: dict, db: Session):
    """The companies whose monitoring policy and app ratings this caller may
    open: None = every company, else their own scope. The manager tier's People
    reach is their team, which names no company - with Full Employee Tracking
    (which includes the policy) it is their own company's (01/01/2027)."""
    from auth import company_of, company_scope, hr_scope, is_team_scope
    scope = hr_scope(user, db)
    if not is_team_scope(scope):
        return scope
    mine = {company_of(user, db)} - {""} if user.get("_tracking_reach") == "company" else set()
    wall = company_scope(user, db)
    return mine if wall is None else mine & set(wall)


def _require_company_tracking_scope(user: dict, company_id: str, db: Session):
    """A company-scoped employee-tracking/HR grant may only touch companies
    within its own scope - same boundary as every other Company Setup tab
    (Departments/Work Sites/Holidays)."""
    scope = _tracking_companies(user, db)
    if scope is not None and company_id not in scope:
        raise HTTPException(404, "Company not found")


@router.get("/monitoring/companies")
def list_monitoring_companies(user: dict = Depends(require_tracking_full), db: Session = Depends(get_db)):
    """The companies whose Workforce Analytics Policy this caller may open
    (11/02/2026) - Settings' company list for a Full Employee Tracking grant
    holder who cannot read People's company list (/hr/entities). Names
    only, within the same scope as the policy routes."""
    from models import HrEntity
    scope = _tracking_companies(user, db)
    return [{"id": e.id, "name": e.name or ""} for e in db.query(HrEntity).order_by(HrEntity.name).all()
            if scope is None or e.id in scope]


@router.get("/monitoring/policy/{company_id}")
def get_company_monitoring_policy(company_id: str, user: dict = Depends(require_tracking_full),
                                  db: Session = Depends(get_db)):
    """Settings -> Company Setup -> a company's Workforce Analytics Policy tab."""
    _require_company_tracking_scope(user, company_id, db)
    return _policy_dict(_get_policy(db, company_id))


@router.put("/monitoring/policy/{company_id}")
def set_company_monitoring_policy(company_id: str, body: MonitoringPolicyIn,
                                  user: dict = Depends(require_tracking_full), db: Session = Depends(get_db)):
    """Admin sets one company's monitoring cadence and what's collected."""
    _require_company_tracking_scope(user, company_id, db)
    p = _get_policy(db, company_id)
    if body.enabled          is not None: p.enabled = int(body.enabled)
    if body.interval_minutes is not None: p.interval_minutes = max(1, min(60, int(body.interval_minutes)))
    if body.randomize        is not None: p.randomize = int(body.randomize)
    if body.track_screens    is not None: p.track_screens = int(body.track_screens)
    if body.track_windows    is not None: p.track_windows = int(body.track_windows)
    if body.track_input      is not None: p.track_input = int(body.track_input)
    if body.track_sites      is not None: p.track_sites = int(body.track_sites)
    # 0 turns the prompt / an alert off; otherwise 5 minutes to 8 hours.
    for _f in ("idle_prompt_min", "idle_alert_min", "unusual_alert_min"):
        _v = getattr(body, _f)
        if _v is not None:
            setattr(p, _f, 0 if int(_v) <= 0 else max(5, min(480, int(_v))))
    p.updated_by, p.updated_at = user["email"], _now_iso()
    db.commit()
    return _policy_dict(p)


@router.get("/monitoring/alerts")
def monitoring_alerts(user: dict = Depends(require_tracking_read), db: Session = Depends(get_db)):
    """The quiet-agent alerts below, plus `flags` (Neil, 12/07/2026,
    agent_stretches.flags): a day's idle past the company's alert minutes and
    unusual-activity stretches - for a person to look at, never a change to
    hours. Same team scope as the alerts."""
    import agent_stretches
    out = _quiet_agent_alerts(user, db)
    visible = _visible_emails(db, user)
    pol_cache, ex_cache = {}, {}

    def _ex(em):
        if em not in ex_cache:
            ex_cache[em] = _is_monitoring_exempt(db, em)
        return ex_cache[em]
    names = {e.work_email: f"{e.first_name} {e.last_name}".strip()
             for e in db.query(NexusEmployee).all() if e.work_email}
    out["flags"] = agent_stretches.flags(
        db, emails=visible, names=names, exempt=_ex,
        policy_for=lambda em: _policy_for_email(db, em, pol_cache))
    return out


def _quiet_agent_alerts(user: dict, db: Session) -> dict:
    """Tamper/coverage alerts: employees who are CLOCKED IN while monitoring is on,
    but whose agent has gone quiet - the honest, visible way to catch someone
    killing/uninstalling the agent to dodge capture. Nothing is hidden; the gap is
    surfaced to their manager (team-scoped) as an attributable event. Computed from
    existing heartbeat/punch/screenshot data - no new storage.

    Policy is per-company now (Sep 19) - each employee's thresholds/gating come
    from THEIR OWN company's policy (cached per company within this request,
    not re-fetched per employee), not one shared setting."""
    pol_cache = {}
    visible = _visible_emails(db, user)   # None = whole company (admin/HR grant)
    now = datetime.now(timezone.utc)

    # Latest punch per employee over the last 2 days → who is currently clocked in.
    since = (now - timedelta(days=2)).isoformat()
    pq = db.query(TimePunch).filter(TimePunch.voided == 0, TimePunch.at >= since)
    if visible is not None:
        if not visible:
            return {"alerts": []}
        pq = pq.filter(TimePunch.employee_email.in_(visible))
    latest = {}
    for p in pq.order_by(TimePunch.at.desc()).all():
        latest.setdefault(p.employee_email, p)
    clocked = {e: p for e, p in latest.items() if p.kind != "out"}
    if not clocked:
        return {"alerts": []}

    names = {e.work_email: f"{e.first_name} {e.last_name}".strip()
             for e in db.query(NexusEmployee).all() if e.work_email}

    def _age(iso):
        try:
            dt = _parse_iso(iso)
            return (now - dt).total_seconds() if dt else None
        except Exception:
            return None

    alerts = []
    for email, punch in clocked.items():
        pol = _policy_for_email(db, email, pol_cache)
        if not pol.enabled:
            continue   # this employee's company has monitoring off entirely
        if _is_monitoring_exempt(db, email):
            continue   # leadership: never captured, so never "not captured" (Neil, 10/08)
        interval_min = max(1, int(pol.interval_minutes or 5))
        # Heartbeat is ~1/min; treat an enrolled agent as "quiet" after 5 min or
        # two capture intervals, whichever is longer. Screenshot gap ~2.5 intervals.
        stale_sec = max(300, interval_min * 60 * 2 + 120)
        shot_gap_sec = int(interval_min * 60 * 2.5) + 120

        dev = (db.query(AgentDevice)
               .filter(AgentDevice.employee_email == email, AgentDevice.revoked == 0)
               .order_by(AgentDevice.last_seen_at.desc()).first())
        last_shot = (db.query(TimeScreenshot)
                     .filter(TimeScreenshot.employee_email == email)
                     .order_by(TimeScreenshot.at.desc()).first())
        shot_age = _age(last_shot.at) if last_shot else None
        seen_age = _age(dev.last_seen_at) if (dev and dev.last_seen_at) else None

        reason = detail = None
        severity = "warning"
        if not dev:
            # Clocked in, monitoring on, but no agent is enrolled for them, and the
            # web widget hasn't sent a frame recently either → not being captured.
            if pol.track_screens and (shot_age is None or shot_age > shot_gap_sec):
                reason, severity = "No agent reporting", "high"
                detail = "Clocked in with no enrolled agent and no recent capture."
        elif seen_age is None or seen_age > stale_sec:
            # A quiet agent whose person is being captured anyway (the
            # in-browser share took over - the Coverage tab shows them as
            # "browser") is not a gap. Neil, 10/08: Arnav sat in this list for
            # a day with "last checked in 1637 min ago" while covered.
            if pol.track_screens and shot_age is not None and shot_age <= shot_gap_sec:
                pass
            else:
                reason, severity = "Agent stopped reporting", "high"
                detail = (f"Last checked in {_ago_words(seen_age)}."
                          if seen_age is not None else "Agent has never checked in.")
        elif pol.track_screens and (shot_age is None or shot_age > shot_gap_sec):
            reason, severity = "No recent screenshots", "warning"
            detail = (f"Agent is reporting but last frame was {_ago_words(shot_age)}."
                      if shot_age is not None else "Agent is reporting but no frames yet.")

        if reason:
            alerts.append({
                "email": email,
                "name": names.get(email) or email.split("@")[0].replace(".", " ").title(),
                "reason": reason, "detail": detail, "severity": severity,
                "clockedInSince": punch.at,
                "deviceName": (dev.device_name or dev.label) if dev else "",
                "lastSeenAt": dev.last_seen_at if dev else "",
                "lastShotAt": last_shot.at if last_shot else "",
            })
    # High severity first, then most-recently clocked in
    alerts.sort(key=lambda a: (a["severity"] != "high", a["clockedInSince"]), reverse=False)
    return {"alerts": alerts, "checkedAt": _now_iso()}


@router.get("/monitoring/coverage")
def monitoring_coverage(user: dict = Depends(require_tracking_read), db: Session = Depends(get_db)):
    """Live coverage roster: everyone currently clocked in, HOW each is being
    captured right now - desktop agent, in-browser Chrome share, or NOT captured
    (the gap). Team-scoped like the alerts feed; derived from punch + heartbeat +
    screenshot data, no new storage. The capture source is read from the most
    recent frame's active_view ("desktop agent ..." = agent, else the browser).

    Policy is per-company now (Sep 19) - each employee's thresholds/gating come
    from THEIR OWN company's policy (cached per company within this request)."""
    pol_cache = {}
    visible = _visible_emails(db, user)
    now = datetime.now(timezone.utc)

    since = (now - timedelta(days=2)).isoformat()
    pq = db.query(TimePunch).filter(TimePunch.voided == 0, TimePunch.at >= since)
    if visible is not None:
        if not visible:
            return {"checkedAt": _now_iso(), "people": []}
        pq = pq.filter(TimePunch.employee_email.in_(visible))
    latest = {}
    for p in pq.order_by(TimePunch.at.desc()).all():
        latest.setdefault(p.employee_email, p)
    clocked = {e: p for e, p in latest.items() if p.kind != "out"}

    names = {e.work_email: f"{e.first_name} {e.last_name}".strip()
             for e in db.query(NexusEmployee).all() if e.work_email}
    def _nm(email):
        return names.get(email) or (email.split("@")[0].replace(".", " ").title() if email else "")
    def _age(iso):
        dt = _parse_iso(iso) if iso else None
        return int((now - dt).total_seconds()) if dt else None

    people = []
    for email, punch in clocked.items():
        pol = _policy_for_email(db, email, pol_cache)
        interval_min = max(1, int(pol.interval_minutes or 5))
        shot_gap_sec = int(interval_min * 60 * 2.5) + 120      # a frame is "recent" within this
        stale_sec = max(300, interval_min * 60 * 2 + 120)      # an agent heartbeat is "live" within this
        screens_required = bool(pol.enabled and pol.track_screens)
        on_break = punch.kind == "break_start"
        exempt = _is_monitoring_exempt(db, email)
        last_shot = (db.query(TimeScreenshot)
                     .filter(TimeScreenshot.employee_email == email)
                     .order_by(TimeScreenshot.at.desc()).first())
        shot_age = _age(last_shot.at) if last_shot else None
        recent = shot_age is not None and shot_age <= shot_gap_sec
        dev = (db.query(AgentDevice)
               .filter(AgentDevice.revoked == 0,
                       (AgentDevice.employee_email == email) | (AgentDevice.active_email == email))
               .order_by(AgentDevice.last_seen_at.desc()).first())
        seen_age = _age(dev.last_seen_at) if (dev and dev.last_seen_at) else None
        agent_online = seen_age is not None and seen_age <= stale_sec
        # Agent vs Chrome share: the heartbeat is the authority. A live agent
        # suppresses the browser's own capture entirely (the widget hides its
        # share control when agentActive), so recent frames while the agent is
        # online ARE agent frames - regardless of the active_view text the agent
        # stamped on them. The old check trusted only a lowercase "desktop agent"
        # prefix on that free-text field, so agent-covered people showed as
        # "Chrome share" (Visesh, Aug 24). The prefix stays as a fallback for a
        # frame that arrived just after the heartbeat went stale.
        via_agent = recent and (agent_online or
                                (last_shot.active_view or "").lower().startswith("desktop agent"))

        if exempt:               status = "exempt"        # leadership - never captured
        elif not screens_required: status = "screens_off"  # policy has capture disabled
        elif on_break:           status = "on_break"      # capture legitimately paused
        elif recent and via_agent: status = "agent"       # desktop agent capturing
        elif recent:             status = "browser"       # in-browser Chrome share
        else:                    status = "gap"           # clocked in, screens on, NOT captured
        people.append({
            "email": email, "name": _nm(email),
            "clockedInSince": punch.at, "onBreak": on_break, "exempt": exempt,
            "status": status, "covered": status != "gap",
            "lastFrameAt": last_shot.at if last_shot else "", "secsSinceFrame": shot_age,
            "agentOnline": agent_online, "deviceName": (dev.device_name or dev.label) if dev else "",
            "agentVersion": (dev.agent_version if dev else "") or "",
            # Live screen-share is possible only when the desktop agent process is
            # actually online (heartbeating) for a non-exempt person with capture on.
            # On break is still watchable (shows a frozen frame), so it's allowed.
            "canWatchLive": bool(agent_online and screens_required and not exempt and _LIVE_ENABLED),
        })
    # Gaps first (need attention), then browser, agent, paused; then by name.
    order = {"gap": 0, "browser": 1, "agent": 2, "on_break": 3, "screens_off": 4, "exempt": 5}
    people.sort(key=lambda x: (order.get(x["status"], 9), x["name"].lower()))
    return {"checkedAt": _now_iso(), "people": people}


# ── Punch-fix requests (employee asks, approver approves/rejects) ─────────────
# An employee can request to ADD a missed punch or REMOVE a wrong one. Nothing
# changes on the timesheet until an approver (HR/manager) approves - then the
# punch is created/voided with a full audit trail. Both parties are notified.

_PR_KINDS = ("in", "out", "break_start", "break_end")


def _pr_dict(r: PunchRequest) -> dict:
    return {
        "id": r.id, "employeeEmail": r.employee_email, "employeeName": r.employee_name,
        "action": r.action, "punchKind": r.punch_kind, "at": r.at, "localDate": r.local_date,
        "targetPunchId": r.target_punch_id, "reason": r.reason, "status": r.status,
        "decidedBy": r.decided_by, "decidedAt": r.decided_at, "decisionNote": r.decision_note,
        "appliedPunchId": r.applied_punch_id, "createdAt": r.created_at,
        "category": r.category or "",
        "dismissed": bool(getattr(r, "employee_dismissed_at", "") or ""),
        # One change to a shift's breaks, decided as one (routers/shift_breaks.py).
        "fixId": getattr(r, "fix_id", "") or "", "fixText": getattr(r, "fix_text", "") or "",
    }


class PunchRequestIn(BaseModel):
    action:         str = "add"          # add | remove
    punch_kind:     Optional[str] = "in" # for add
    at:             Optional[str] = ""   # for add: UTC ISO of the requested punch
    target_punch_id: Optional[str] = ""  # for remove
    reason:         str = ""
    tz_offset_min:  Optional[int] = 0
    category:       Optional[str] = ""   # add, clock-in only: the Type - '' Regular, Sick / Vacation / Personal
    # The AM / PM guard (long_shift.py): the employee saw the "more than 11
    # hours" warning and says the times are right - their reason explains it.
    confirm_long:   Optional[bool] = False


def _long_shift_issue(db: Session, email: str, *, kind: str, at: str, tz_offset_min: int,
                      punch_id: str = "", extra: list = None):
    """long_shift.check for a punch `kind` at `at` (UTC ISO) among the
    person's live punches within a day of it - `punch_id` is the punch being
    moved (left out), `extra` (kind, at) pairs not real yet (pending requests)."""
    import long_shift
    t = _parse_iso(at or "")
    if t is None or kind not in KINDS:
        return None
    lo = (t - timedelta(hours=26)).strftime("%Y-%m-%dT%H:%M:%S")
    hi = (t + timedelta(hours=26)).strftime("%Y-%m-%dT%H:%M:%S")
    rows = (db.query(TimePunch)
            .filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                    TimePunch.at >= lo, TimePunch.at <= hi).all())
    others = [(p.kind, _parse_iso(p.at or "")) for p in rows if p.id != punch_id]
    others += [(k, _parse_iso(a or "")) for k, a in (extra or [])]
    return long_shift.check([(k, x) for k, x in others if x is not None], kind, t, tz_offset_min or 0)


def _guard_long_shift(issue, confirm: bool, reason: str) -> None:
    """An employee's long shift goes through only when they confirmed it AND
    gave a reason (the approver reads why); otherwise 422 with the AM / PM
    message and the suggested time for the form."""
    if issue and not (confirm and (reason or "").strip()):
        raise HTTPException(422, issue)


def _long_note(issue) -> str:
    """' (Long shift confirmed: 13 hr 10 min)' - added to a confirmed request's
    reason so the approver sees it was flagged."""
    if not issue:
        return ""
    h, m = divmod(int(issue["minutes"]), 60)
    return f" (Long shift confirmed: {h} hr {m} min)"


def _pending_add_pairs(db: Session, email: str) -> list:
    """(kind, at) of the employee's pending add requests - punches they asked
    for count as real when judging a new one (a missing in, then its out)."""
    return [(r.punch_kind, r.at) for r in db.query(PunchRequest)
            .filter(PunchRequest.employee_email == email, PunchRequest.status == "pending",
                    PunchRequest.action == "add").all() if r.at]


@router.post("/punch-requests")
def create_punch_request(body: PunchRequestIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    email = user["email"]
    reason = (body.reason or "").strip()
    if not reason:
        raise HTTPException(400, "Please give a reason so your approver can review it.")
    action = body.action if body.action in ("add", "remove") else "add"
    now = _now_iso()
    at_utc, target_id, local_date = "", "", _local_date(now, body.tz_offset_min or 0)
    if action == "add":
        if body.punch_kind not in _PR_KINDS:
            raise HTTPException(400, f"punch_kind must be one of {_PR_KINDS}")
        at_utc = (body.at or "").strip()
        _pt = _parse_iso(at_utc) if at_utc else None
        if not _pt:
            raise HTTPException(400, "Pick the date and time for the punch.")
        # Bound the requested time: a FUTURE punch becomes the "last punch"
        # (state = max(at)) and jams clock-in/out until that moment passes; a
        # very old one is almost certainly an error. (self_manual has the same
        # guards.)
        _ptz = _pt if _pt.tzinfo else _pt.replace(tzinfo=timezone.utc)
        _now_dt = datetime.now(timezone.utc)
        if _ptz > _now_dt + timedelta(minutes=5):
            raise HTTPException(400, "You can't request a punch in the future.")
        if _ptz < _now_dt - timedelta(days=45):
            raise HTTPException(400, "That date is too far back - ask HR to add it for you.")
        local_date = _local_date(at_utc, body.tz_offset_min or 0)
    else:  # remove
        target_id = (body.target_punch_id or "").strip()
        tp = db.query(TimePunch).filter(TimePunch.id == target_id,
                                        TimePunch.employee_email == email, TimePunch.voided == 0).first()
        if not tp:
            raise HTTPException(404, "That punch isn't yours or no longer exists.")
        local_date = tp.local_date
    # A request, not a change: allowed whoever holds the timesheet; one the
    # manager already approved goes back to them (Oct 16).
    _guard_time_days(db, email, _time_days(db, email, at_utc or tp.at, local_date,
                                           (body.tz_offset_min if action == "add" else tp.tz_offset_min) or 0),
                     email, employee_request=True)
    if action == "add":
        # The same fix asked for twice (same punch, same minute) is one fix:
        # employees re-filed when nothing seemed to happen, and every copy
        # after the first one approved then failed for HR (Charmi, Oct 7).
        probe = PunchRequest(employee_email=email, action="add", punch_kind=body.punch_kind, at=at_utc)
        if _pr_dupes(db, probe, lock=False):
            raise HTTPException(409, "You already asked for this fix.")
        if _same_live_punch(db, probe) is not None:
            raise HTTPException(409, "That punch is already on your time sheet.")
        # The employee's other pending add requests count as if real: asking
        # for an in, then for its out, is how a missing pair gets requested.
        from types import SimpleNamespace
        pending = [SimpleNamespace(id=r.id, kind=r.punch_kind, at=(r.at or "")[:19], local_date=r.local_date)
                   for r in db.query(PunchRequest).filter(PunchRequest.employee_email == email,
                                                          PunchRequest.status == "pending",
                                                          PunchRequest.action == "add").all()]
        if body.punch_kind == "in":
            at_utc = _clear_of_out(at_utc, _punches_near(db, email, local_date) + [(p.kind, p.at) for p in pending])
        _guard_punch_order(db, email, kind=body.punch_kind or "in", at=at_utc, local_date=local_date,
                           extra=pending)
        _guard_break_counts(db, email, kind=body.punch_kind or "in", at=at_utc, local_date=local_date,
                            tz_offset_min=body.tz_offset_min or 0, extra=pending, asking=True)
        # AM / PM guard (Charmi, Oct 21): more than 11 hours from the shift's
        # first punch is refused unless the employee confirms and explains.
        _long = _long_shift_issue(db, email, kind=body.punch_kind or "in", at=at_utc,
                                  tz_offset_min=body.tz_offset_min or 0, extra=[(p.kind, p.at) for p in pending])
        _guard_long_shift(_long, bool(body.confirm_long), reason)
        reason += _long_note(_long)
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
    name = f"{emp.first_name} {emp.last_name}".strip() if emp else email.split("@")[0].replace(".", " ").title()
    category = ((body.category or "").strip()[:80]
                if action == "add" and (body.punch_kind or "in") == "in" else "")
    import leave_balances
    if category:
        # Paid leave needs paid leave left (Neil, Oct 19: before 90 days
        # "they can mark that they're sick, but they don't get the ability to
        # credit sick pay"). Only once balances are set up (leave_balances.py).
        _bucket = leave_balances.bucket_of(category)
        _have = leave_balances.available(db, email, _bucket, local_date) if _bucket else None
        if _have is not None and _have <= 0:
            if _bucket == "sick":
                raise HTTPException(400, f"You have no paid sick time available, so this can't be marked {category}. Leave it "
                                         "unpaid, or choose Vacation to ask to use your vacation hours.")
            raise HTTPException(400, f"You have no paid {_bucket} time available, so this can't be marked "
                                     f"{category}. Choose Regular, or ask HR about your balance.")
    req = PunchRequest(id=str(uuid.uuid4()), employee_email=email, employee_name=name,
                       action=action, punch_kind=body.punch_kind or "in", at=at_utc,
                       local_date=local_date, tz_offset_min=body.tz_offset_min or 0,
                       target_punch_id=target_id, reason=reason, status="pending", created_at=now,
                       category=category)
    if action == "add" and body.punch_kind in ("in", "out"):
        # With what they already asked for: a day arrives as an in, then its out.
        _asked = [SimpleNamespace(kind=q.punch_kind, at=q.at, local_date=q.local_date, category=q.category)
                  for q in db.query(PunchRequest).filter(PunchRequest.employee_email == email, PunchRequest.status == "pending",
                                                         PunchRequest.action == "add").all()]
        _guard_sick_left(db, email, local_date, leave_balances.open_sick_hours(db, email, local_date, _asked),
                         _asked + [SimpleNamespace(kind=req.punch_kind, at=at_utc, local_date=local_date, category=category)], own=True)
    db.add(req)
    # Notify the approver - the employee's manager, or ALL managers if none is set,
    # so a no-manager employee's request still reaches someone.
    # Plain English, not field names (Neil, 10/08: "add a break_end punch"
    # -> "add a break end punch at 1:20 PM"): the kind's label plus the time
    # the fix is about, so the approver reads it without opening the request.
    if action == "add":
        what = f"add a {_kind_label(body.punch_kind)} punch at {_us_time(at_utc, body.tz_offset_min or 0)}"
        if category:
            what += f" as {category}"
    else:
        what = f"remove their {_kind_label(tp.kind)} punch at {_us_time(tp.at, tp.tz_offset_min or 0)}"
    # Open lands on the request itself - People > Time > Punch requests with
    # this row highlighted (Neil, 10/02: "doesn't take me to Amy's approval,
    # it just takes me to the time card area"). The timecard keys stay so an
    # older client still opens the person's card.
    action = {**_timecard_action(db, req.employee_email, local_date),
              "sub": "hr-time-requests", "punchRequestId": req.id}
    _notify_approvers(db, employee_email=req.employee_email, title="Time Sheet Fix Requested",
                      body=f"{name} asked to {what} on {_us_day(local_date)}.\nReason: {reason}",
                      ref_id=req.id, action=action)
    db.commit()
    return _pr_dict(req)


def _with_deciders(db: Session, rows: list) -> list:
    """Adds `decidedByName` - who approved or rejected each request, by name,
    so the history reads "Approved by Miranda Lee" (Neil, Oct 29 2026)."""
    who = {(r.get("decidedBy") or "").strip().lower() for r in rows} - {""}
    names = {em: f"{f or ''} {ln or ''}".strip() for em, f, ln in
             db.query(NexusEmployee.work_email, NexusEmployee.first_name, NexusEmployee.last_name)
             .filter(NexusEmployee.work_email.in_(sorted(who))).all()} if who else {}
    for r in rows:
        em = (r.get("decidedBy") or "").strip().lower()
        r["decidedByName"] = names.get(em) or em.split("@")[0].replace(".", " ").title()
    return rows


@router.get("/punch-requests/mine")
def my_punch_requests(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # 100, not 50: the employee's Past Requests reads back further than the
    # current period (Neil, Oct 29 2026 - what was asked stays visible).
    rows = (db.query(PunchRequest).filter(PunchRequest.employee_email == user["email"])
            .order_by(PunchRequest.created_at.desc()).limit(100).all())
    return _with_deciders(db, [_pr_dict(r) for r in rows])


def _my_request(db: Session, req_id: str, email: str) -> PunchRequest:
    r = (db.query(PunchRequest)
         .filter(PunchRequest.id == req_id, PunchRequest.employee_email == email)
         .with_for_update().first())
    if not r:
        raise HTTPException(404, "Request not found")
    return r


@router.post("/punch-requests/{req_id}/cancel")
def cancel_punch_request(req_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The employee takes back their own request while it is still pending -
    one filed by mistake otherwise sat there blocking the right one as a
    duplicate, with no way out (Miranda, Oct 18). Nothing was on the timecard
    yet, so nothing changes there; the approver's notice is closed."""
    email = user["email"]
    r = _my_request(db, req_id, email)
    if r.status == "cancelled":
        return _pr_dict(r)
    if r.status != "pending":
        raise HTTPException(409, f"This request was already {r.status} - it can't be cancelled.")
    if r.fix_id:
        from routers import shift_breaks
        shift_breaks.take_back(db, r.fix_id, email)
        db.commit()
        db.refresh(r)
        return _pr_dict(r)
    now = _now_iso()
    r.status = "cancelled"
    r.decided_by, r.decided_at, r.decision_note = email, now, "Cancelled by the employee"
    r.employee_dismissed_at = now
    for n in (db.query(NexusNotification)
              .filter(NexusNotification.ref_id == r.id, NexusNotification.type == "custom_alert",
                      NexusNotification.actioned == False)  # noqa: E712
              .all()):
        n.actioned = True
    db.commit()
    return _pr_dict(r)


@router.post("/punch-requests/{req_id}/dismiss")
def dismiss_punch_request(req_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Clear a decided request from the employee's own list. Stored on the
    row, not in the browser, so it stays cleared on every device and login
    (Miranda, Oct 18: "clear ALL these old notifications EVERY time")."""
    r = _my_request(db, req_id, user["email"])
    if r.status == "pending":
        raise HTTPException(409, "This request is still waiting for your approver - cancel it instead.")
    if not r.employee_dismissed_at:
        r.employee_dismissed_at = _now_iso()
        db.commit()
    return _pr_dict(r)


@router.post("/punch-requests/dismiss-decided")
def dismiss_decided_punch_requests(from_: str = Query("", alias="from"), to: str = Query(""),
                                   user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Clear All: my decided requests leave my list - only those whose punch is
    in [from, to] when the screen names its period, so a refusal from another
    one is still there to read."""
    now = _now_iso()
    q = (db.query(PunchRequest)
         .filter(PunchRequest.employee_email == user["email"], PunchRequest.status != "pending",
                 func.coalesce(PunchRequest.employee_dismissed_at, "") == ""))
    if isinstance(from_, str) and from_:
        q = q.filter(PunchRequest.local_date >= from_)
    if isinstance(to, str) and to:
        q = q.filter(PunchRequest.local_date <= to)
    n = (q
         .update({PunchRequest.employee_dismissed_at: now}, synchronize_session=False))
    db.commit()
    return {"cleared": n}


@router.get("/punch-requests")
def list_punch_requests(status: str = "pending", from_: str = Query("", alias="from"), to: str = "",
                        user: dict = Depends(require_approval_read), db: Session = Depends(get_db)):
    """Approver review queue - team-scoped, so a manager sees only their reports'.
    `status=decided` is the history (Neil, Oct 29 2026): every approved or
    rejected request - what the employee asked, who decided, the note -
    without the copies closed as duplicates; `from` / `to` (YYYY-MM-DD)
    bound it by the day the punch is for."""
    # Called directly too (approvals_inbox, tests): an unset `from` is the
    # Query default object there, not a string.
    from_ = from_ if isinstance(from_, str) else ""
    visible = _visible_emails(db, user)
    q = db.query(PunchRequest)
    if status == "decided":
        q = q.filter(PunchRequest.status.in_(("approved", "rejected")),
                     ~func.coalesce(PunchRequest.decision_note, "").like("Duplicate of%"))
    elif status:
        q = q.filter(PunchRequest.status == status)
    if from_:
        q = q.filter(PunchRequest.local_date >= from_)
    if to:
        q = q.filter(PunchRequest.local_date <= to)
    if visible is not None:
        if not visible:
            return []
        q = q.filter(PunchRequest.employee_email.in_(visible))
    # Your own pending fixes are not yours to decide (Neil, Oct 18) - they wait
    # on your manager / HR, so they leave your approver queue. History stays.
    if status == "pending":
        q = q.filter(PunchRequest.employee_email != (user.get("email") or "").lower())
    order = PunchRequest.decided_at.desc() if status == "decided" else PunchRequest.created_at.desc()
    rows = _with_deciders(db, [_pr_dict(r) for r in q.order_by(order).limit(500 if status == "decided" else 200).all()])
    meta = _people_meta(db, [r["employeeEmail"] for r in rows])
    zones = _employee_tzs(db, [r["employeeEmail"] for r in rows])
    for r in rows:
        r["department"] = meta.get((r["employeeEmail"] or "").lower(), {}).get("department", "")
        # The EMPLOYEE's zone, so the approver reads the time they asked for
        # (Oct 19: Miranda's 8:30 AM Pacific showed as 9:00 PM to India).
        r["timeZone"] = zones[(r["employeeEmail"] or "").lower()]
    if status == "pending":
        # Each fix read against the scheduled shift that day (Neil,
        # 12/13/2026, timesheet_outcome.fix_reading) - words only, the
        # approver still decides.
        import timesheet_outcome
        timesheet_outcome.fix_readings(db, rows)
    return _mark_for(db, user, rows, "employeeEmail")


class PunchRequestDecision(BaseModel):
    status: str            # approved | rejected
    note:   Optional[str] = ""
    # The approver's Type for an added clock-in (Oct 21: Valinda approved
    # Amy's Personal block with the note "Please use sick time", and it still
    # paid as Personal - a note changes nothing). None = keep the employee's;
    # '' or "Regular" = worked time; else Sick / Vacation / Personal.
    category: Optional[str] = None


_KIND_RANK = {"in": 0, "break_start": 1, "break_end": 2, "out": 3}


def _kind_label(kind: str) -> str:
    return {"in": "clock-in", "out": "clock-out", "break_start": "break start", "break_end": "break end"}.get(kind, kind)


def _punch_neighbors(db: Session, email: str, at: str):
    """The real (non-voided) punch immediately before and after a time."""
    p_ = (db.query(TimePunch)
          .filter(TimePunch.employee_email == email, TimePunch.voided == 0, TimePunch.at <= at)
          .order_by(TimePunch.at.desc(), TimePunch.created_at.desc()).first())
    n_ = (db.query(TimePunch)
          .filter(TimePunch.employee_email == email, TimePunch.voided == 0, TimePunch.at > at)
          .order_by(TimePunch.at.asc(), TimePunch.created_at.asc()).first())
    return p_, n_


def _pr_minute(at: str) -> str:
    """A requested punch time to the minute - the duplicate key's clock part."""
    return (at or "")[:16].replace(" ", "T")


def _pr_dupes(db: Session, r, lock: bool = True) -> list:
    """The employee's OTHER pending 'add' requests for the very same punch
    (same kind, same minute). They are one fix: approving or rejecting one
    closes the rest (Charmi, Oct 7 - 3x the same clock-out, 2x the same
    break end; approving one left every copy failing)."""
    if getattr(r, "action", "add") != "add" or not r.at:
        return []
    q = db.query(PunchRequest).filter(PunchRequest.employee_email == r.employee_email,
                                      PunchRequest.status == "pending", PunchRequest.action == "add",
                                      PunchRequest.punch_kind == r.punch_kind)
    if r.id:
        q = q.filter(PunchRequest.id != r.id)
    if lock:
        q = q.with_for_update()
    key = _pr_minute(r.at)
    return [d for d in q.all() if _pr_minute(d.at) == key]


def _same_live_punch(db: Session, r):
    """A real (non-voided) punch of the requested kind already at the
    requested minute - the fix is already on the timecard."""
    if not r.at:
        return None
    key = _pr_minute(r.at)
    rows = (db.query(TimePunch)
            .filter(TimePunch.employee_email == r.employee_email, TimePunch.voided == 0,
                    TimePunch.kind == r.punch_kind, TimePunch.at >= key, TimePunch.at < key + ":60")
            .all())
    return next((p for p in rows if _pr_minute(p.at) == key), None)


def _close_dupes(db: Session, reqs: list, user: dict, now: str, note: str) -> int:
    """Close the pending copies of each request in `reqs` as duplicates.
    No bell or email to the employee - the request they meant was decided."""
    done = {q.id for q in reqs}
    closed = 0
    for q in reqs:
        for d in _pr_dupes(db, q):
            if d.id in done:
                continue
            done.add(d.id)
            d.status = "rejected"
            d.decided_by, d.decided_at, d.decision_note = user["email"], now, note
            closed += 1
    _close_approver_notices(db, done, reqs[0].employee_email if reqs else "")
    return closed


def _close_approver_notices(db: Session, ref_ids, employee_email: str) -> None:
    """A request is decided once, by any one approver: close EVERY approver's
    open notice for it (the manager, the reporting line, HR, stand-ins), not
    only the decider's - the rest kept the yellow bar for a request already
    handled (Oct 19 audit). Same as cancel_punch_request. The employee's own
    notices are left alone; ones written in this request are not flushed yet."""
    ids = sorted({i for i in ref_ids if i})
    if not ids:
        return
    for n in (db.query(NexusNotification)
              .filter(NexusNotification.ref_id.in_(ids), NexusNotification.type == "custom_alert",
                      NexusNotification.actioned == False,  # noqa: E712
                      NexusNotification.recipient != (employee_email or "").strip().lower())
              .all()):
        n.actioned = True


_DUPE_APPROVED = "Duplicate of an approved request"
_DUPE_REJECTED = "Duplicate of a rejected request"
_DUPE_ON_CARD = "Duplicate of a punch already on the time sheet"


def _punch_when(p) -> tuple:
    """(time, date) of a punch or request in the employee's local time, US
    format: ('4:00 PM', '09/23/2026')."""
    dt = _parse_iso(p.at or "")
    if not dt:
        return (p.at or "", "")
    loc = dt - timedelta(minutes=getattr(p, "tz_offset_min", 0) or 0)
    return (f"{loc.hour % 12 or 12}:{loc:%M} {'AM' if loc.hour < 12 else 'PM'}", loc.strftime("%m/%d/%Y"))


_PROBLEM_WORDS = {
    "missing_out":       "a shift with no clock-out",
    "out_without_in":    "a clock-out with no clock-in before it",
    "missing_break_end": "a break that never ended",
    "inverted":          "a clock-out earlier than its clock-in",
}


def _first_name(db: Session, email: str) -> str:
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
    if emp and (emp.first_name or "").strip():
        return emp.first_name.strip()
    return (email or "").split("@")[0].split(".")[0].title() or "the employee"


def _punch_list_text(punches: list, day: str) -> str:
    """'Clock In 8:00 AM, Break Start 12:00 PM, Clock Out 5:00 PM' for one day."""
    names = {"in": "Clock In", "out": "Clock Out", "break_start": "Break Start", "break_end": "Break End"}
    parts = [f"{names.get(p.kind, p.kind)} {_punch_when(p)[0]}" for p in punches if p.local_date == day]
    return ", ".join(parts) if parts else "no punches"


def _day_problems(db: Session, email: str, punches: list, days: set) -> set:
    """(local_date, problem) pairs that block sign-off - judged by the SAME
    engine the timesheet, Submit and HR sign-off use (_day_summaries), plus a
    clock-out earlier than its clock-in (_inverted_days)."""
    summ = _day_summaries(punches, _round_min(db, email), break_cfg=_break_cfg_for(db, email))
    out = {(d, f) for d, v in summ.items() if d in days for f in v.get("flags", []) if f in _BLOCKING_EXCEPTIONS}
    return out | {(d, "inverted") for d in _inverted_days(punches, days)}


def _cannot_apply_msg(db: Session, reqs: list, problems: set, punches_after: list) -> str:
    """Plain words for the one case approving really cannot go ahead, e.g.
    "Vicki's break start at 5:32 PM on 09/15/2026 can't be added as it stands:
    the timecard for 09/15/2026 would then have a break that never ended. With
    it, that day reads: Clock In 9:00 AM, Break Start 5:32 PM, Clock Out
    9:10 PM. Ask Vicki for the missing time, or open the timecard and set the
    times there." (Visesh, Oct 7: the old wording - "would place a 'break_end'
    after a 'in'" - meant nothing to HR and kept sign-off blocked.)"""
    r = reqs[0]
    who = _first_name(db, r.employee_email)
    t, d = _punch_when(r)
    if len(reqs) > 1:
        what = " and ".join(f"{_kind_label(q.punch_kind)} at {_punch_when(q)[0]}" for q in reqs)
    else:
        what = f"{_kind_label(r.punch_kind)} at {t}"
    day, prob = sorted(problems)[0]
    try:
        us_day = datetime.strptime(day, "%Y-%m-%d").strftime("%m/%d/%Y")
    except ValueError:
        us_day = d
    # A lone clock-out asked for on a day with nothing else on it (11/17/2026,
    # Valinda: "Add clock-out at 5:00 PM" with "Use vacation day please" on a
    # day off) is not a punch to fix - say what to do instead.
    if (len(reqs) == 1 and r.punch_kind == "out" and prob == "out_without_in" and day == r.local_date
            and not any(p.local_date == day and p.id != r.id for p in punches_after)):
        why = (r.reason or "").strip()
        return (f"{who} asked for a clock-out at {t} on {us_day}, but nothing else is on that day, so a "
                f"clock-out alone can't go in." + (f' {who}\'s note: "{why[:120]}".' if why else "")
                + f" If {who} was off that day, Reject this and use Add on {us_day} to put in the time off "
                  f"(Vacation, Sick or Personal); if {who} worked, Reject it and add the shift with both times.")
    return (f"{who}'s {what} on {d} can't be added as it stands: the time sheet for {us_day} would then have "
            f"{_PROBLEM_WORDS.get(prob, 'a punch out of order')}. With it, that day reads: "
            f"{_punch_list_text(punches_after, day)}. Ask {who} for the missing time, or open the time sheet "
            f"and set the times there.")


def _apply_add_chain(db: Session, reqs: list, user: dict, now: str) -> list:
    """Insert the punches a run of pending 'add' requests ask for.

    Judged by what actually matters - the timesheet the employee and HR sign
    (Visesh, Oct 7: HR could not approve plain fixes like "my break ended at
    2:01 PM" because a later break end already sat on the card, so sign-off
    stayed blocked). The day is run through the same engine that pays and that
    blocks sign-off (_day_problems); the fix goes in unless it would leave the
    day with a NEW blocking problem (a shift with no clock-out, a clock-out
    with no clock-in, a break that never ended, an out before its in). A day
    that is already messy never blocks a fix that does not make it worse.

    A fix often REPLACES a punch pressed by mistake - Break instead of Clock
    Out, or a clock-out a few minutes off. When the only thing in the way is
    one punch of the same kind on the same day, that punch is set aside
    (voided, kept for audit with who and why) and the employee's time is used:
    HR approving the request is the sign-off for that change.

    Returns human descriptions of anything replaced ("the clock-out at
    5:00 PM"). Raises 409 with a plain-English message otherwise."""
    from types import SimpleNamespace
    email = reqs[0].employee_email
    req_ids = {q.id for q in reqs}
    req_days = {q.local_date for q in reqs if q.local_date}
    days = set()
    for dd in req_days:
        base = date.fromisoformat(dd[:10])
        days |= {(base + timedelta(days=k)).isoformat() for k in (-1, 0, 1)}
    live = _live_punches(db, email, min(days), max(days)) if days else []
    cols = [c.key for c in TimePunch.__table__.columns]

    def copy(p):
        return SimpleNamespace(**{c: getattr(p, c) for c in cols})

    def requested(q):
        blank = {k: None for k in cols}
        blank.update(id=q.id, employee_email=email, kind=q.punch_kind, at=(q.at or "")[:19], local_date=q.local_date,
                     tz_offset_min=q.tz_offset_min or 0, voided=0, source="manual", geo_status="no_location")
        return SimpleNamespace(**blank)

    def simulate(skip: set) -> list:
        rows = [copy(p) for p in live if p.id not in skip] + [requested(q) for q in reqs]
        # A requested punch at the same second as a real one goes first, so a
        # break end typed for 2:23 PM ends the break that started at 2:23 PM.
        return sorted(rows, key=lambda c: ((c.at or "")[:19], 0 if c.id in req_ids else 1))

    before = _day_problems(db, email, [copy(p) for p in live], days)
    after_rows = simulate(set())
    lost = _uncounted_breaks(after_rows)
    if any(q.fix_id and (q.id in lost or _break_outside_shift(after_rows, q.id)) for q in reqs):
        raise HTTPException(409, f"The shift {_first_name(db, email)} asked for this break in is not on the time sheet as it was. "
                                 "Reject this, then set the breaks yourself with Edit Breaks.")
    new = _day_problems(db, email, after_rows, days) - before
    replaced = []
    pick = None
    if new:
        kinds = {q.punch_kind for q in reqs}
        times = [t for t in (_parse_iso(q.at or "") for q in reqs) if t]

        def distance(p):
            t = _parse_iso(p.at or "")
            return min((abs((t - x).total_seconds()) for x in times), default=1e12) if t else 1e12

        cands = sorted((p for p in live if p.local_date in req_days and p.kind in kinds), key=distance)
        pick = next((c for c in cands if not (_day_problems(db, email, simulate({c.id}), days) - before)), None)
        if pick is None:
            raise HTTPException(409, _cannot_apply_msg(db, reqs, new, after_rows))
        pick.voided = 1
        pick.adjusted_by, pick.adjusted_at = user["email"], now
        pick.adjust_note = ("Replaced by an approved punch fix: " + ", ".join(
            f"{_kind_label(q.punch_kind)} at {_punch_when(q)[0]}" for q in reqs) + f" (approved by {_display_name(db, user['email'])}).")
        replaced.append(f"the {_kind_label(pick.kind)} at {_punch_when(pick)[0]}")
        db.flush()
    # A break punch the fix makes redundant - the old break end pressed at
    # the end of the day once the real one is in (Michael, 09/30: break end
    # 2:01 PM approved, the 6:29 PM one left over), or a second break start
    # right after the first - is cleared off the card. Pay already ignored it,
    # so totals do not move; the timecard just stops showing two in a row.
    final = simulate({pick.id} if replaced else set())
    gone = {pick.id} if replaced else set()
    for i, c in enumerate(final):
        if (i and c.id not in req_ids and c.kind in ("break_start", "break_end")
                and c.local_date in req_days and final[i - 1].kind == c.kind
                and (final[i - 1].id in req_ids or final[i - 1].id in gone)):
            row = next((p for p in live if p.id == c.id), None)
            if row is not None and not row.voided:
                row.voided = 1
                row.adjusted_by, row.adjusted_at = user["email"], now
                row.adjust_note = (f"No longer needed: the approved punch fix set this {_kind_label(c.kind)} "
                                   f"at {_punch_when(final[i - 1])[0]} (approved by {_display_name(db, user['email'])}).")
                replaced.append(f"the extra {_kind_label(c.kind)} at {_punch_when(c)[0]}")
                gone.add(c.id)
    db.flush()
    for q in reqs:
        tp = TimePunch(id=str(uuid.uuid4()), employee_email=q.employee_email, kind=q.punch_kind,
                       at=q.at, local_date=q.local_date, tz_offset_min=q.tz_offset_min or 0,
                       geo_status="no_location", source="manual", note=(q.reason or "")[:300],
                       category=(q.category or "") if q.punch_kind == "in" else "",
                       created_by=user["email"], created_at=now,
                       adjust_note=f"Approved punch-fix request by {_display_name(db, user['email'])}")
        db.add(tp)
        db.flush()
        q.applied_punch_id = tp.id
    return replaced


def _pending_partners(db: Session, r) -> list:
    """The employee's other pending 'add' requests that fall between the real
    punches on either side of this request - the partner half of a
    clock-in/clock-out or break pair - in the order they must be applied."""
    prev, nxt = _punch_neighbors(db, r.employee_email, r.at)
    q = (db.query(PunchRequest)
         .filter(PunchRequest.employee_email == r.employee_email, PunchRequest.status == "pending",
                 PunchRequest.action == "add", PunchRequest.id != r.id)
         .with_for_update())
    if prev is not None:
        q = q.filter(PunchRequest.at >= prev.at)
    if nxt is not None:
        q = q.filter(PunchRequest.at <= nxt.at)
    rows = [p for p in q.all() if p.at and p.punch_kind in _KIND_RANK]
    rows.sort(key=lambda p: (p.at, _KIND_RANK[p.punch_kind], p.created_at or ""))
    # Copies of the same fix are one fix: never chain a punch in twice (the
    # copies are closed as duplicates once the chain is applied).
    seen = {(r.punch_kind, _pr_minute(r.at))}
    out = []
    for p in rows:
        key = (p.punch_kind, _pr_minute(p.at))
        if key not in seen:
            seen.add(key)
            out.append(p)
    chain = _same_shift(out, r)
    if any(p.fix_id for p in [*chain, r]):
        # A break change goes in whole or waits for its own decision - never
        # the part of it another fix would pull along.
        from routers import shift_breaks
        ids = {p.id for p in [*chain, r]}
        split = {f for f in {p.fix_id for p in [*chain, r] if p.fix_id} if shift_breaks.is_split(db, f, r.employee_email, ids)}
        if r.fix_id in split and r.fix_id:
            raise HTTPException(409, "This break is inside a shift that is still waiting. Approve the shift first, then the break.")
        chain = [p for p in chain if p.fix_id not in split]
    return chain


def _same_shift(partners: list, r) -> list:
    """Only the partners in the SAME shift as `r`: from its clock-in to its
    clock-out. Two missed days in a row with no real punch between them
    (Charmi, Oct 21: "both days get approved at the same time, rather than
    doing one at a time") used to chain as one run, so approving Monday's
    clock-in also approved Tuesday's whole day. Each day is decided on its
    own now; Approve All / Approve Selected still takes them together."""
    run = sorted(partners + [r], key=lambda p: (p.at, _KIND_RANK.get(p.punch_kind, 9), p.created_at or ""))
    i = next(k for k, p in enumerate(run) if p.id == r.id)

    def gap(a, b):
        ta, tb = _parse_iso(a.at or ""), _parse_iso(b.at or "")
        return (tb - ta).total_seconds() / 60 if ta and tb else 0

    lo = hi = i
    if r.punch_kind != "in":
        while lo > 0 and run[lo - 1].punch_kind != "out" and gap(run[lo - 1], run[lo]) <= _MAX_SHIFT_MIN:
            lo -= 1
            if run[lo].punch_kind == "in":
                break
    if r.punch_kind != "out":
        while hi < len(run) - 1 and run[hi + 1].punch_kind != "in" and gap(run[hi], run[hi + 1]) <= _MAX_SHIFT_MIN:
            hi += 1
            if run[hi].punch_kind == "out":
                break
    return [p for p in run[lo:hi + 1] if p.id != r.id]


_REQUEST_MATE = {"in": "out", "break_start": "break_end", "out": "in", "break_end": "break_start"}


def _request_mate(chain: list, r):
    """The other half of `r` in a time-ordered run of pending requests: the
    request right after an opener (clock-in / break start) when it is its
    closer, or right before a closer when it is its opener. None otherwise."""
    i = next((k for k, p in enumerate(chain) if p.id == r.id), None)
    if i is None:
        return None
    want = _REQUEST_MATE.get(r.punch_kind)
    j = i + 1 if r.punch_kind in ("in", "break_start") else i - 1
    if 0 <= j < len(chain) and chain[j].punch_kind == want:
        return chain[j]
    return None


def _refuse_own_decision(user: dict, employee_email: str) -> None:
    """Nobody decides their own punch fix or punch edit - a manager's team
    scope includes themself, so without this they could approve their own
    (the same rule as a time sheet's self-review and time off). Their
    request still reaches their manager / HR / the Global Admins
    (_notify_approvers), so it never sits with nobody to decide it."""
    if (employee_email or "").strip().lower() == (user.get("email") or "").strip().lower():
        raise HTTPException(403, "Someone else must approve your own punch fix.")


def _pr_what(r) -> str:
    """What a request asked for, with its date, for the employee's notice:
    'add a clock-in punch at 8:30 AM on 10/17/2026' (Miranda, Oct 18 - the
    notices and the list never said which day)."""
    if r.action == "add" and r.at:
        t, d = _punch_when(r)
        return f"add a {_kind_label(r.punch_kind)} punch at {t} on {d}"
    day = _us_day(r.local_date)
    return f"remove a punch on {day}" if day else "remove a punch"


@router.patch("/punch-requests/{req_id}")
def decide_punch_request(req_id: str, body: PunchRequestDecision,
                         user: dict = Depends(require_approval_write), db: Session = Depends(get_db)):
    _lock_time_sheet(db, db.query(PunchRequest.employee_email).filter(PunchRequest.id == req_id).scalar() or "")
    r = db.query(PunchRequest).filter(PunchRequest.id == req_id).with_for_update().first()
    if not r:
        raise HTTPException(404, "Request not found")
    _refuse_own_decision(user, r.employee_email)
    visible = _visible_emails(db, user)
    if visible is not None and r.employee_email not in visible:
        raise HTTPException(403, "That employee isn't on your team.")
    if r.status != "pending":
        # A copy already closed as a duplicate (its twin was decided first):
        # nothing to do, so a bulk "Approve selected" skips it instead of failing.
        # Same for one already decided the way it is asked again (approved
        # together with its partner earlier in the same "Approve selected").
        if (r.decision_note or "").startswith("Duplicate of") or r.status == body.status:
            return _pr_dict(r)
        raise HTTPException(409, f"This request was already {r.status}.")
    decision = body.status if body.status in ("approved", "rejected") else ""
    if not decision:
        raise HTTPException(400, "status must be approved or rejected")
    if r.fix_id:
        from routers import shift_breaks
        if shift_breaks.decided_whole(db, r.fix_id, r.employee_email, decision):
            shift_breaks.decide(db, r.fix_id, r.employee_email, user, decision, body.note or "")
            db.refresh(r)
            return _pr_dict(r)
    if decision == "approved":
        # Approving writes a punch, so a finalized (paid) period refuses it the
        # same way a direct edit does (Oct 16) - rejecting is always allowed.
        _tp = (db.query(TimePunch.at, TimePunch.tz_offset_min).filter(TimePunch.id == r.target_punch_id).first()
               if r.action != "add" else None)
        _days = _time_days(db, r.employee_email, _tp[0] if _tp else r.at, r.local_date,
                           (_tp[1] if _tp else r.tz_offset_min) or 0)
        _why = (f"punch fix approved: {_kind_label(r.punch_kind)} punch "
                f"{'added' if r.action == 'add' else 'removed'} on {_us_day(r.local_date)}")
        _open_for_fix(db, r.employee_email, _days, user["email"], _why)
    now = _now_iso()
    note = (body.note or "").strip()
    if decision == "approved" and r.action == "add":
        # The punch this asks for is already on the timecard (a copy of it was
        # approved before duplicates were closed automatically): close this one
        # and its copies as duplicates instead of refusing - quietly, the fix
        # the employee asked for is in.
        if _same_live_punch(db, r) is not None:
            _close_dupes(db, [r], user, now, _DUPE_ON_CARD)
            r.status = "rejected"
            r.decided_by, r.decided_at, r.decision_note = user["email"], now, _DUPE_ON_CARD
            db.commit()
            return _pr_dict(r)
    _sick = _open_sick(db, r.employee_email, r.local_date) if decision == "approved" else 0.0
    partners = []
    if decision == "approved" and r.action == "add" and r.punch_kind == "in" and body.category is not None:
        _cat = body.category.strip()[:80]
        _cat = "" if _cat.lower() == "regular" else _cat
        if _cat != (r.category or ""):
            was = r.category or "Regular"
            r.category = _cat
            note = (note + " " if note else "") + f"Type changed from {was} to {_cat or 'Regular'}."
    if decision == "approved":
        if r.action == "add":
            # Re-validate the sequence at approval time: inserting this punch must
            # not create an illegal transition (e.g. two 'in's with no 'out'
            # between), which would corrupt the FIFO worked-minute pairing.
            # Requests arrive in pairs (clock-in + clock-out, break start + break
            # end) and the approver usually clicks the later one first (Charmi,
            # Sep 9). The pending partners between the neighboring real punches
            # go in together with this one as one chain; if that chain cannot
            # go in, this request is tried on its own. Nothing is half applied.
            partners = _pending_partners(db, r)
            # Their days too: a clock-in asked for the evening before is the earlier period's.
            _open_for_fix(db, r.employee_email, sorted({p.local_date for p in partners} - set(_days)), user["email"], _why)
            voided_strays = None
            if partners:
                chain = sorted(partners + [r], key=lambda p: (p.at, _KIND_RANK.get(p.punch_kind, 9)))
                try:
                    # _apply_add_chain writes nothing until every check passed.
                    voided_strays = _apply_add_chain(db, chain, user, now)
                except HTTPException as chain_err:
                    if chain_err.status_code != 409 or r.fix_id:
                        raise          # a break change never goes in by halves
                    # One stray request in the run (a clock-in asked for with
                    # no clock-out) sank every pair around it, and the request
                    # alone fails too - nothing could be approved (Pranshu,
                    # Oct 13). Try the request with just its own other half.
                    mate = _request_mate(chain, r)
                    partners = []
                    if mate is not None:
                        try:
                            voided_strays = _apply_add_chain(db, sorted([mate, r], key=lambda p: (p.at, _KIND_RANK.get(p.punch_kind, 9))),
                                                             user, now)
                            partners = [mate]
                        except HTTPException as pair_err:
                            if pair_err.status_code != 409:
                                raise
            if voided_strays is None:
                voided_strays = _apply_add_chain(db, [r], user, now)
            _guard_sick_left(db, r.employee_email, r.local_date, _sick)
            if partners:
                for p in partners:
                    p.status = "approved"
                    p.decided_by, p.decided_at = user["email"], now
                    p.decision_note = _decided_note(db, user, p.employee_email,
                                                    f"Approved together with the {_kind_label(r.punch_kind)} "
                                                    f"at {_punch_when(r)[0]} on {_punch_when(r)[1]}.")
                    _hr_notify(db, p.employee_email, "Time Sheet Fix Approved",
                               f"Your request to {_pr_what(p)} was approved.",
                               ref_id=p.id, action={"view": "timeclock", "sub": "timesheet"})
                note = (note + " " if note else "") + "Also added the " + ", ".join(
                    f"{_kind_label(p.punch_kind)} at {_punch_when(p)[0]}" for p in partners) + " from the same fix."
            if voided_strays:
                note = (note + " " if note else "") + f"Replaced {', '.join(voided_strays)} on the time sheet."
        else:  # remove → void the target punch (kept for audit, excluded from totals)
            tp = db.query(TimePunch).filter(TimePunch.id == r.target_punch_id).first()
            if tp:
                tp.voided = 1
                tp.adjusted_by = user["email"]
                tp.adjusted_at = now
                tp.adjust_note = f"Voided via approved punch-fix request. {note}".strip()
                r.applied_punch_id = tp.id
        _hr_notify(db, r.employee_email, "Time Sheet Fix Approved",
                   f"Your request to {_pr_what(r)} was approved."
                   + (f" Note: {note}" if note else ""),
                   ref_id=r.id, action={"view": "timeclock", "sub": "timesheet"})
        # Every copy of an applied fix is now a duplicate (no bell for those).
        _close_dupes(db, [r] + partners, user, now, _DUPE_APPROVED)
    else:  # rejected
        _hr_notify(db, r.employee_email, "Time Sheet Fix Rejected",
                   f"Your request to {_pr_what(r)} was not approved."
                   + (f" Reason: {note}" if note else ""),
                   ref_id=r.id, action={"view": "timeclock", "sub": "timesheet"})
        _close_dupes(db, [r], user, now, _DUPE_REJECTED)
    r.status = decision
    # A stand-in's decision records who it was decided for (approver delegation).
    r.decided_by, r.decided_at = user["email"], now
    r.decision_note = _decided_note(db, user, r.employee_email, note)
    _audit_delegated(db, user, r.employee_email, f"{decision.title()} punch fix request", "punch_requests", r.id)
    db.commit()
    return _pr_dict(r)


# ── Employee self-edit of a punch TIME (applies to display now, to pay only on
#    approval). Separate from the manager's final `adjust_punch` (PATCH /punches)
#    and from add/remove punch-requests. ────────────────────────────────────────

def _recall_signing_for_fix(db: Session, email: str, local_date: str, actor: str, note: str) -> None:
    """An approver applying the employee's own fix while the timesheet is out
    for signature pulls the envelope back (timesheet_review.recall_for_change)
    rather than being refused - see guard_edit's employee_request."""
    import timesheet_review
    r = timesheet_review.review_covering(db, (email or "").lower(), (local_date or "")[:10])
    if r is not None and r.status == "signing":
        timesheet_review.recall_for_change(db, r, actor, note)


def _open_for_fix(db: Session, email: str, days, actor: str, note: str) -> None:
    """Every day an approved fix touches must take it: none finalized, one out
    for signature recalled, the review told."""
    for d in days:
        _guard_not_finalized(db, email, d)
    for d in days:
        _recall_signing_for_fix(db, email, d, actor, note)
        _guard_review(db, email, d, actor, employee_request=True)


def _notify_approvers(db: Session, *, employee_email: str, title: str, body: str,
                      ref_id: str = "", action: Optional[dict] = None) -> None:
    """Route a timecard request to the employee's manager and the Global Admins
    (_team_alert_recipients) - never a broadcast to every manager. With no
    manager on file the Global Admins still get it, so it is never dropped.
    A timecard adjustment waiting on a manager is a priority notice (Neil,
    call of 09/29).

    Oct 16 (Neil): "the manager instantly gets a pop-up, HR gets a pop-up,
    anybody manager plus plus gets a pop-up" - so the edit is handled the day
    it happens, not at the end of the pay period. Plus everyone above the
    manager in the employee's reporting line and their Backup Manager - never
    unrelated managers (the Sep 25 rule stands). Plus the live stand-in of
    any of those approvers (approver delegation, Oct 17)."""
    _notify_team_alert(db, employee_email=employee_email, actor_email=employee_email,
                       title=title, body=body, ref_id=ref_id, action=action, priority=1,
                       requested_by=employee_email,
                       extra_recipients=_reporting_line(db, employee_email) + _approver_stand_ins(db, employee_email))


def _reporting_line(db: Session, employee_email: str) -> list[str]:
    """The employee's manager, that manager's manager and on up, and their
    Backup Manager (backup_manager.resolve)."""
    import backup_manager
    people, hr = backup_manager.roster(db)
    em = (employee_email or "").strip().lower()
    out = []
    bk = backup_manager.resolve(em, people, hr)[0]
    if bk:
        out.append(bk)
    seen, cur = {em}, people.get(em, ("", "", ""))[0]
    while cur and cur not in seen and len(seen) < 15:
        seen.add(cur)
        if cur not in out:
            out.append(cur)
        cur = people.get(cur, ("", "", ""))[0]
    return out


class PunchEditIn(BaseModel):
    punch_id: str
    at: str                       # proposed new time (UTC ISO)
    reason: Optional[str] = ""    # optional justification
    confirm_long: Optional[bool] = False   # AM / PM guard: confirmed, with a reason (long_shift.py)


@router.post("/punch-edits")
def request_punch_edit(body: PunchEditIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Employee proposes a new time for one of their OWN punches. The proposal
    shows on the timesheet immediately (both the employee and HR see the same row),
    flagged pending, but has NO effect on pay - worked-minutes keep using the
    current `at` until an approver accepts. Reason is optional."""
    email = user["email"]
    row = db.query(TimePunch).filter(TimePunch.id == body.punch_id).first()
    if not row or row.voided:
        raise HTTPException(404, "That punch isn't available.")
    if row.employee_email != email:
        raise HTTPException(403, "You can only edit your own punches.")
    _guard_time_days(db, email, _time_days(db, email, row.at, row.local_date, row.tz_offset_min or 0), email,
                     employee_request=True)
    at = (body.at or "").strip()
    t = _parse_iso(at)
    if not t:
        raise HTTPException(400, "Pick a valid date and time.")
    _tz = t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    if _tz > datetime.now(timezone.utc) + timedelta(minutes=5):
        raise HTTPException(400, "You can't set a punch time in the future.")
    _new_day = _local_date(at[:19], row.tz_offset_min or 0)
    _landing = [d for d in _time_days(db, email, at[:19], _new_day, row.tz_offset_min or 0) if d != row.local_date]
    _guard_time_days(db, email, _landing, email)
    _guard_punch_order(db, email, kind=row.kind, at=at, punch_id=row.id, local_date=_new_day)
    _guard_break_counts(db, email, kind=row.kind, at=at, punch_id=row.id, local_date=_new_day, tz_offset_min=row.tz_offset_min or 0)
    _long = _long_shift_issue(db, email, kind=row.kind, at=at, tz_offset_min=row.tz_offset_min or 0,
                              punch_id=row.id, extra=_pending_add_pairs(db, email))
    _guard_long_shift(_long, bool(body.confirm_long), body.reason or "")
    if row.fix_id:
        # A new time for one punch of a break change still waiting replaces the
        # whole change: the approver must never read one time and approve another.
        from routers import shift_breaks
        shift_breaks.take_back(db, row.fix_id, row.employee_email)
        row.fix_id = row.fix_text = ""
    row.pending_at = at[:19]
    row.edit_reason = ((body.reason or "").strip() + _long_note(_long))[:300]
    row.edited_by, row.edited_at, row.edit_status = email, _now_iso(), "pending"
    row.edit_reviewed_by, row.edit_reviewed_at = "", ""
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
    name = f"{emp.first_name} {emp.last_name}".strip() if emp else email.split("@")[0].replace(".", " ").title()
    _notify_approvers(db, employee_email=email, title="Time Sheet Edit Requested",
                      body=f"{name} asked to adjust their {_kind_label(row.kind)} punch on {_us_day(row.local_date)}."
                      + (f"\nReason: {row.edit_reason}" if row.edit_reason else ""),
                      ref_id=row.id, action=_timecard_action(db, email, row.local_date))
    db.commit()
    return _serialize(row)


class PunchEditDecision(BaseModel):
    status: str                   # approved | rejected
    note: Optional[str] = ""
    # The proposed time the approver was looking at. The employee can change
    # it while the list is open: what was not read is never approved.
    pending_at: Optional[str] = None


@router.patch("/punch-edits/{punch_id}")
def decide_punch_edit(punch_id: str, body: PunchEditDecision,
                      user: dict = Depends(require_approval_write), db: Session = Depends(get_db)):
    """Approver accepts or rejects an employee's pending punch-time edit. On
    approve, the proposed time becomes the pay-effective `at` (it now counts toward
    hours). On reject, the proposal is discarded and `at` is unchanged."""
    _fix = db.query(TimePunch.fix_id, TimePunch.employee_email).filter(TimePunch.id == punch_id).first()
    if _fix:
        _lock_time_sheet(db, _fix[1])
    if _fix and _fix[0]:
        # Requests are locked before punches everywhere a break change is touched.
        db.query(PunchRequest.id).filter(PunchRequest.employee_email == _fix[1], PunchRequest.fix_id == _fix[0]).with_for_update().all()
    row = db.query(TimePunch).filter(TimePunch.id == punch_id).with_for_update().first()
    if not row:
        raise HTTPException(404, "Punch not found")
    if row.edit_status != "pending" or not row.pending_at:
        if row.fix_id and row.edit_status == body.status:
            return _serialize(row)     # decided a moment ago with the rest of its break change
        raise HTTPException(409, "There is no pending edit on this punch.")
    _refuse_own_decision(user, row.employee_email)
    visible = _visible_emails(db, user)
    if visible is not None and row.employee_email not in visible:
        raise HTTPException(403, "That employee isn't on your team.")
    decision = body.status if body.status in ("approved", "rejected") else ""
    if not decision:
        raise HTTPException(400, "status must be approved or rejected")
    if body.pending_at and body.pending_at[:19] != row.pending_at[:19]:
        raise HTTPException(409, f"{_first_name(db, row.employee_email)} changed this request to "
                                 f"{_us_time(row.pending_at, row.tz_offset_min or 0)} while you had it open. Look at it again.")
    if row.fix_id:
        from routers import shift_breaks
        shift_breaks.decide(db, row.fix_id, row.employee_email, user, decision, body.note or "")
        db.refresh(row)
        return _serialize(row)
    if decision == "approved":
        # The employee's own fix, applied by the approver: an envelope out for
        # signature is recalled, never a refusal (Neil, 10/08).
        # The day the punch LANDS on is locked the same way as the day it
        # leaves (Oct 16): an overnight clock-out moved back across a
        # period boundary could land inside a finalized or signing period.
        # Rejecting changes no hours, so a finalized period never refuses it.
        _new_day = _local_date(row.pending_at[:19], row.tz_offset_min or 0)
        _tz = row.tz_offset_min or 0
        _open_for_fix(db, row.employee_email,
                      sorted({*_time_days(db, row.employee_email, row.at, row.local_date, _tz),
                              *_time_days(db, row.employee_email, row.pending_at[:19], _new_day, _tz)}),
                      user["email"], f"punch edit approved: {_kind_label(row.kind)} punch on {_us_day(row.local_date)}")
    now = _now_iso()
    note = (body.note or "").strip()
    if decision == "approved":
        _guard_punch_order(db, row.employee_email, kind=row.kind, at=row.pending_at, punch_id=row.id,
                           local_date=_new_day)
        if not row.original_at:            # freeze the pre-edit value once
            row.original_at = row.at
        _sick = _open_sick(db, row.employee_email, _new_day)
        row.at = row.pending_at[:19]
        row.local_date = _new_day
        db.flush()
        _guard_sick_left(db, row.employee_email, _new_day, _sick)
        # Stamp the change time so any day/period approval or employee signature on
        # this day goes STALE - team_timesheet keys staleness on
        # max(created_at, adjusted_at); without this, an approved edit silently
        # changes pay under an existing sign-off.
        row.adjusted_at = now
        _hr_notify(db, row.employee_email, "Punch Edit Approved",
                   f"Your edited {row.kind} punch time was approved and now counts toward your hours."
                   + (f" Note: {note}" if note else ""),
                   ref_id=row.id, action={"view": "timeclock", "sub": "timesheet"})
    else:
        _hr_notify(db, row.employee_email, "Punch Edit Rejected",
                   f"Your edited {row.kind} punch time was not approved; your time sheet is unchanged."
                   + (f" Reason: {note}" if note else ""),
                   ref_id=row.id, action={"view": "timeclock", "sub": "timesheet"})
    # Kept after the decision, whichever way it went (Neil, Oct 29 2026).
    row.edit_requested_at = (row.pending_at or "")[:19]
    row.edit_note = note[:500]
    row.pending_at = ""
    row.edit_status = decision
    row.edit_reviewed_by, row.edit_reviewed_at = user["email"], now
    _close_approver_notices(db, [row.id], row.employee_email)
    _audit_delegated(db, user, row.employee_email, f"{decision.title()} punch edit", "time_punches", row.id)
    db.commit()
    return _serialize(row)


@router.get("/punch-edits")
def list_pending_punch_edits(user: dict = Depends(require_approval_read), db: Session = Depends(get_db)):
    """Pending employee punch-time edits awaiting review, scoped to the approver's team."""
    visible = _visible_emails(db, user)
    q = db.query(TimePunch).filter(TimePunch.edit_status == "pending", TimePunch.voided == 0,
                                   TimePunch.employee_email != (user.get("email") or "").lower())   # not your own (Oct 18)
    if visible is not None:
        q = q.filter(TimePunch.employee_email.in_(visible))
    names = {e.work_email: f"{e.first_name} {e.last_name}".strip()
             for e in db.query(NexusEmployee).all() if e.work_email}
    out = []
    for p in q.order_by(TimePunch.edited_at.desc()).all():
        d = _serialize(p)
        d["employeeName"] = names.get(p.employee_email) or p.employee_email.split("@")[0].replace(".", " ").title()
        out.append(d)
    return _mark_for(db, user, out, "email")


# ── Silent agent enrollment (no-login, token-authenticated devices) ───────────
# The "Silent App User" model: an admin mints a device token bound to an
# employee; the install command drops it on the machine; the agent authenticates
# with X-Agent-Token instead of a Microsoft login. The token is scoped to ONLY
# the agent endpoints below - it grants no access to the rest of the API.

def _hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def get_agent_device(request: Request, db: Session = Depends(get_db)) -> AgentDevice:
    raw = request.headers.get("X-Agent-Token", "")
    if not raw:
        raise HTTPException(401, "Missing agent token")
    dev = (db.query(AgentDevice)
           .filter(AgentDevice.token_hash == _hash_token(raw), AgentDevice.revoked == 0)
           .first())
    if not dev:
        raise HTTPException(401, "Invalid or revoked agent token")
    return dev


# ── Shared-PC pairing (browser <-> local agent, nonce challenge) ──────────────
# The browser must NOT send a raw device_id (it could lie). Instead: the website
# mints a nonce for the logged-in employee; the browser hands it to the LOCAL
# agent over localhost; the agent CLAIMS it by POSTing here with its own device
# token (proving which physical PC it is); clock-in then binds employee+device via
# the nonce. A rogue web page can't get a nonce (needs an authed Nexus session),
# and a rogue localhost process can't claim one (needs a valid device token).
_PAIR_TTL_SEC = 180


def _resolve_pairing(db: Session, nonce: str, email: str):
    """(AgentPairing, AgentDevice) for a valid, unused, recent nonce the agent has
    claimed for `email`; else None. Locks the row against double-spend."""
    if not nonce:
        return None
    p = db.query(AgentPairing).filter(AgentPairing.nonce == nonce).with_for_update().first()
    if not p or p.used or p.employee_email != email or not p.device_id:
        return None
    ts = _parse_iso(p.created_at)
    if ts is None:
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    if (datetime.now(timezone.utc) - ts).total_seconds() > _PAIR_TTL_SEC:
        return None
    dev = db.query(AgentDevice).filter(AgentDevice.id == p.device_id, AgentDevice.revoked == 0).first()
    return (p, dev) if dev else None


@router.post("/agent/pair-challenge")
def agent_pair_challenge(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Website mints a one-time nonce for the logged-in employee; the browser hands
    it to the local agent, and clock-in spends it. Prunes this employee's old
    nonces so they can't pile up."""
    email = user["email"]
    cutoff = (datetime.now(timezone.utc) - timedelta(seconds=_PAIR_TTL_SEC)).strftime("%Y-%m-%dT%H:%M:%S")
    db.query(AgentPairing).filter(
        AgentPairing.employee_email == email,
        ((AgentPairing.used == 1) | (AgentPairing.created_at < cutoff))
    ).delete(synchronize_session=False)
    nonce = secrets.token_urlsafe(24)
    db.add(AgentPairing(nonce=nonce, employee_email=email, created_at=_now_iso()))
    db.commit()
    return {"nonce": nonce, "expiresInSec": _PAIR_TTL_SEC}


class PairClaimIn(BaseModel):
    nonce: str


@router.post("/agent/pair")
def agent_pair(body: PairClaimIn, dev: AgentDevice = Depends(get_agent_device),
               db: Session = Depends(get_db)):
    """The local agent claims a nonce with its OWN device token, stamping the
    trusted device_id onto it - which is what lets the browser never send a
    device_id itself."""
    p = db.query(AgentPairing).filter(AgentPairing.nonce == (body.nonce or "")).with_for_update().first()
    if not p or p.used:
        raise HTTPException(404, "Unknown or spent pairing nonce")
    ts = _parse_iso(p.created_at)
    if ts is None:
        raise HTTPException(410, "Pairing nonce expired")
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    if (datetime.now(timezone.utc) - ts).total_seconds() > _PAIR_TTL_SEC:
        raise HTTPException(410, "Pairing nonce expired")
    p.device_id = dev.id
    dev.last_seen_at = _now_iso()
    db.commit()
    return {"ok": True, "deviceId": dev.id, "deviceName": dev.device_name or ""}


class EnrollIn(BaseModel):
    email: str
    label: Optional[str] = ""


@router.post("/agent/enroll")
def agent_enroll(body: EnrollIn, user: dict = Depends(require_tracking_full), db: Session = Depends(get_db)):
    """Mint a fresh device token for an employee. The raw token is returned ONCE
    (only its hash is stored) - the portal bakes it into the install command."""
    email = body.email.strip().lower()
    if "@" not in email:
        raise HTTPException(400, "A valid employee email is required")
    raw = secrets.token_urlsafe(32)
    now = _now_iso()
    dev = AgentDevice(id=str(uuid.uuid4()), employee_email=email, token_hash=_hash_token(raw),
                      label=(body.label or "").strip()[:120], created_by=user["email"], created_at=now)
    db.add(dev)
    db.commit()
    return {"deviceId": dev.id, "token": raw, "email": email}


# Where the CLI installer + agent bundle are hosted, and what the installed agent
# should target. Install/bundle URLs come from a public store (uploaded at release
# - the service key that writes storage lives on the server, not a laptop). The
# API/Web defaults match desktop-agent/src/config.js so the command targets dev
# even before the URLs are set.
_AGENT_INSTALL_URL = os.getenv("NEXUS_AGENT_INSTALL_URL", "")
_AGENT_BUNDLE_URL  = os.getenv("NEXUS_AGENT_BUNDLE_URL", "")
_AGENT_API_BASE    = os.getenv("NEXUS_AGENT_API_BASE",
    "https://greens-nexus-api-dev-a6fad4brawevg8de.westus2-01.azurewebsites.net")
_AGENT_WEB_BASE    = os.getenv("NEXUS_AGENT_WEB_BASE", "https://dev.nexus.greensglobal.com")
# Shared enrollment secret. One value the install one-liner carries on EVERY PC;
# each machine trades it for its own device token at install time (self-enroll).
# Rotate/revoke by changing this env var. If unset, self-enroll is disabled.
_AGENT_ENROLL_KEY  = os.getenv("NEXUS_AGENT_ENROLL_KEY", "")
# Auto-update manifest. The installed agents' updater task polls /agent/manifest
# and pulls a new bundle when _AGENT_VERSION is ahead of what a PC runs. Leave
# _AGENT_VERSION unset to disable auto-update (the manifest reports no target, so
# every agent stays put). _AGENT_BUNDLE_SHA256 lets the updater verify the download
# before it swaps files - set it to the sha256 of the hosted bundle.
_AGENT_VERSION        = os.getenv("NEXUS_AGENT_VERSION", "")
_AGENT_BUNDLE_SHA256  = os.getenv("NEXUS_AGENT_BUNDLE_SHA256", "")
_AGENT_MIN_VERSION    = os.getenv("NEXUS_AGENT_MIN_VERSION", "")   # reserved: force-update floor
# Shared secret the CI publish step presents to POST /agent/release. Set on the API
# (dev+prod) and in the CI secrets; if unset, the publish endpoint is disabled and
# the manifest falls back to the env vars above.
_AGENT_PUBLISH_KEY    = os.getenv("NEXUS_AGENT_PUBLISH_KEY", "")

# ── Live screen view (on-demand WebRTC) config ───────────────────────────────
# A manager can watch a clocked-in employee's screen in real time. The media is a
# WebRTC peer stream agent<->browser; because both sit behind NAT we relay through
# Cloudflare Realtime TURN. These two secrets come from the Cloudflare dashboard
# (Realtime -> TURN -> create key). If unset, live view is disabled everywhere
# (the coverage button hides and every live endpoint 503s) - the rest of
# monitoring is unaffected, so shipping this dark is safe.
_CF_TURN_KEY_ID    = os.getenv("NEXUS_CF_TURN_KEY_ID", "")
_CF_TURN_API_TOKEN = os.getenv("NEXUS_CF_TURN_API_TOKEN", "")
_LIVE_ENABLED      = bool(_CF_TURN_KEY_ID and _CF_TURN_API_TOKEN)
_LIVE_TTL_SEC      = 25          # a session with no poll from either side this long is dead
_LIVE_ICE_TTL_SEC  = 3600        # lifetime of the short-lived TURN credential


def _live_ice_servers() -> list:
    """Mint short-lived TURN credentials from Cloudflare Realtime for one session.
    Returns an RTCConfiguration-style iceServers list both peers use. Blocking
    httpx is fine here - this is a sync endpoint handler (threadpool), not the
    async event loop."""
    r = httpx.post(
        f"https://rtc.live.cloudflare.com/v1/turn/keys/{_CF_TURN_KEY_ID}/credentials/generate",
        headers={"Authorization": f"Bearer {_CF_TURN_API_TOKEN}"},
        json={"ttl": _LIVE_ICE_TTL_SEC}, timeout=10.0)
    r.raise_for_status()
    ice = (r.json() or {}).get("iceServers")
    # Cloudflare returns iceServers as a LIST of entries (each a urls array +
    # username/credential), already including a STUN url - pass it straight to
    # RTCPeerConnection. Tolerate a single-object shape too, and fall back to a
    # bare public STUN only if the response is unexpectedly empty.
    if isinstance(ice, list) and ice:
        return ice
    if isinstance(ice, dict) and ice:
        return [ice]
    return [{"urls": "stun:stun.cloudflare.com:3478"}]


def _ps_oneliner(script: str) -> str:
    """Wrap a PowerShell script into a paste-anywhere one-liner via -EncodedCommand.
    The script is base64'd (UTF-16LE, what PowerShell expects), so the pasted text
    carries NO quotes, URLs, or $-variables in the clear. That makes it immune to:
      - chat/linkifier mangling (a bare 'https://...ps1' followed by a quote used to
        get linkified and the trailing ' swallowed as %27, breaking the string),
      - cmd-vs-PowerShell quoting differences and $env: double-expansion when pasted
        into a live PowerShell session.
    It runs identically in Command Prompt and PowerShell."""
    b64 = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    return f"powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand {b64}"


@router.get("/agent/install-command")
def agent_install_command(user: dict = Depends(require_tracking_full), db: Session = Depends(get_db)):
    """Return the ONE reusable Windows one-liner used on every PC (like Flowace's
    silent command). It downloads the installer + agent bundle and installs the
    DISCLOSED agent (visible tray icon; nothing covert), carrying the shared
    enrollment key - each machine self-enrolls its own device identity on install.
    Run it in an ELEVATED prompt for the employee-proof service that covers every
    profile on the PC; a normal prompt does a removable per-user install. Who gets
    attributed is decided by whoever clocks in on the website (shared-PC pairing)."""
    # New installs get the same build the updater targets: the current published
    # release wins over the env bundle (which went stale at 0.8.5 and left fresh
    # PCs a version behind until the updater caught up).
    rel = (db.query(AgentRelease).filter(AgentRelease.is_current == 1, AgentRelease.version != "",
                                         AgentRelease.bundle_url != "")
           .order_by(AgentRelease.published_at.desc()).first())
    current_bundle = (rel.bundle_url if rel else "") or _AGENT_BUNDLE_URL
    configured = bool(_AGENT_INSTALL_URL and current_bundle and _AGENT_ENROLL_KEY)
    install_url = _AGENT_INSTALL_URL or "<set NEXUS_AGENT_INSTALL_URL>"
    bundle_url  = current_bundle or "<set NEXUS_AGENT_BUNDLE_URL>"
    enroll_key  = _AGENT_ENROLL_KEY or "<set NEXUS_AGENT_ENROLL_KEY>"
    # Fetch install.ps1 to a temp file, run it with the shared key + targets, clean
    # up. Single-quoted PS literals; the key/urls carry no quote chars to escape.
    inner = (
        "$p=Join-Path $env:TEMP 'nexus-install.ps1'; "
        f"Invoke-WebRequest -UseBasicParsing '{install_url}' -OutFile $p; "
        f"& $p -Source '{bundle_url}' -EnrollKey '{enroll_key}' "
        f"-ApiBase '{_AGENT_API_BASE}' -WebBase '{_AGENT_WEB_BASE}'; "
        "Remove-Item $p -Force"
    )
    # Uninstall one-liner. No 106 MB bundle needed, so the script is served straight
    # from this API (no storage upload) - each machine fetches + runs it.
    uninstall_url = f"{_AGENT_API_BASE}/timeclock/agent/uninstall.ps1"
    uinner = (
        "$p=Join-Path $env:TEMP 'nexus-uninstall.ps1'; "
        f"Invoke-WebRequest -UseBasicParsing '{uninstall_url}' -OutFile $p; "
        "& $p; Remove-Item $p -Force"
    )
    return {
        "configured": configured,
        "command": _ps_oneliner(inner),
        "uninstallCommand": _ps_oneliner(uinner),
        "note": ("Same command on every PC. Run it in an elevated (admin) prompt - "
                 "elevated installs the employee-proof service covering every profile; "
                 "a normal prompt installs per-user for the current profile only. Works "
                 "the same pasted into Command Prompt or PowerShell."),
        "uninstallNote": ("Removes the agent from a PC. Run elevated to also remove the "
                          "machine-wide service + Program Files install; a normal prompt "
                          "removes a per-user install. Revoking the token below is separate."),
    }


# Uninstaller script, served so the uninstall one-liner can fetch it (mirrors
# desktop-agent/install/uninstall.ps1 - keep them in sync). No secrets inside, so
# it's public; it only removes local files/service on the machine that runs it.
_UNINSTALL_PS1 = r'''# Plugin - uninstaller (served by the Nexus API).
# Elevated: also removes the machine-wide Plugin + Program Files
# install. Normal: removes the per-user install + Startup entry. Local only -
# revoke the device token separately in Nexus -> Admin -> Monitoring.
$ErrorActionPreference = 'SilentlyContinue'
$APP = 'Plugin'
$isAdmin = ([Security.Principal.WindowsPrincipal] `
  [Security.Principal.WindowsIdentity]::GetCurrent()
).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (Get-Service -Name 'Plugin' -ErrorAction SilentlyContinue) {
  if ($isAdmin) {
    sc.exe stop Plugin | Out-Null
    Start-Sleep -Seconds 2
    sc.exe delete Plugin | Out-Null
    Write-Host "Removed the Plugin service."
  } else {
    Write-Host "A machine-wide service is installed - re-run AS ADMINISTRATOR to remove it."
  }
}

Get-Process -Name $APP -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 500
Remove-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name $APP -ErrorAction SilentlyContinue

$paths = @(
  (Join-Path $env:LOCALAPPDATA "Programs\$APP"),
  (Join-Path $env:APPDATA $APP),
  (Join-Path $env:ProgramData $APP)
)
if ($isAdmin) { $paths += (Join-Path $env:ProgramFiles $APP) }
foreach ($p in $paths) { if (Test-Path $p) { Remove-Item $p -Recurse -Force; Write-Host "Removed $p" } }
if ($isAdmin) { [Environment]::SetEnvironmentVariable('NEXUS_AGENT_EXE', $null, 'Machine') }

# Remove the firewall allow-rule the installer added (no-op if absent).
Get-NetFirewallRule -DisplayName 'Plugin Agent' -ErrorAction SilentlyContinue |
  Remove-NetFirewallRule -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Plugin removed from this PC."
'''


@router.get("/agent/uninstall.ps1")
def agent_uninstall_script():
    """Public uninstaller script the uninstall one-liner downloads. No secrets; it
    only removes the agent's local files/service on the machine that runs it."""
    return PlainTextResponse(_UNINSTALL_PS1, media_type="text/plain; charset=utf-8")


class SelfEnrollIn(BaseModel):
    enroll_key: str
    hostname: Optional[str] = ""
    mac: Optional[str] = ""
    platform: Optional[str] = ""
    device_user: Optional[str] = ""


@router.post("/agent/self-enroll")
def agent_self_enroll(body: SelfEnrollIn, db: Session = Depends(get_db)):
    """Trade the shared enrollment key for THIS machine's own device token. Called
    by install.ps1 once per PC at install time (no Nexus login on the box). Gated
    only by the shared key - by design, since the target has no user identity;
    identity is bound later at website clock-in. Idempotent per MAC so a reinstall
    rotates the token onto the existing PC row instead of piling up duplicates."""
    if not _AGENT_ENROLL_KEY:
        raise HTTPException(503, "Self-enrollment is not enabled")
    if not body.enroll_key or not secrets.compare_digest(body.enroll_key.strip(), _AGENT_ENROLL_KEY):
        raise HTTPException(403, "Invalid enrollment key")
    raw = secrets.token_urlsafe(32)
    now = _now_iso()
    mac = (body.mac or "").strip().lower()
    dev = None
    if mac:
        dev = (db.query(AgentDevice)
               .filter(AgentDevice.mac == mac, AgentDevice.revoked == 0)
               .order_by(AgentDevice.created_at.desc()).first())
    if dev:
        dev.token_hash = _hash_token(raw)     # reinstall on a known PC -> rotate token
        dev.device_name = (body.hostname or dev.device_name or "")[:120]
        dev.device_user = (body.device_user or dev.device_user or "")[:120]
        dev.platform = (body.platform or dev.platform or "")[:60]
        dev.last_seen_at = now
    else:
        dev = AgentDevice(id=str(uuid.uuid4()), employee_email="",   # no owner: shared PC
                          token_hash=_hash_token(raw), label="Self-enrolled PC",
                          device_name=(body.hostname or "")[:120],
                          device_user=(body.device_user or "")[:120],
                          mac=mac[:120], platform=(body.platform or "")[:60],
                          created_by="self-enroll", created_at=now, last_seen_at=now)
        db.add(dev)
    db.commit()
    return {"deviceId": dev.id, "token": raw}


@router.get("/agent/devices")
def agent_devices(user: dict = Depends(require_tracking), db: Session = Depends(get_db)):
    """Silent App Tracking: every enrolled computer, self-described on check-in."""
    names = {e.work_email: f"{e.first_name} {e.last_name}".strip()
             for e in db.query(NexusEmployee).all() if e.work_email}
    # Revoked devices vanish from the list (row kept for audit; token already dead).
    rows = (db.query(AgentDevice).filter(AgentDevice.revoked == 0)
            .order_by(AgentDevice.created_at.desc()).all())
    def _nm(email):
        if not email:
            return ""
        return names.get(email) or email.split("@")[0].replace(".", " ").title()
    # Live status: online = heartbeat within 150s (agent beats every 60s);
    # capturing = online AND the subject (bound user or assigned owner) is on a live
    # shift with screen capture enabled. Offline => powered off, asleep, killed, or
    # uninstalled (indistinguishable from here, so we just report "offline").
    # Policy is per-company now (Sep 19) - resolved per device's subject, cached
    # per company within this request.
    pol_cache = {}
    now = datetime.now(timezone.utc)
    online_cutoff = (now - timedelta(seconds=150)).strftime("%Y-%m-%dT%H:%M:%S")
    import computer_usage
    unpaired = computer_usage.unpaired_ips(db, _is_monitoring_exempt)
    out = []
    for d in rows:
        _ts = _parse_iso(d.last_seen_at) if d.last_seen_at else None
        secs = int((now - _ts).total_seconds()) if _ts else None
        online = bool(d.last_seen_at and d.last_seen_at >= online_cutoff)
        subject = (d.active_email or d.employee_email or "").strip()
        pol = _policy_for_email(db, subject, pol_cache)
        cap_on = bool(pol.enabled and pol.track_screens)

        # Clock state of the bound user and of the enroll owner (only worth a
        # query while the agent is online).
        def _clk(em):
            return _punch_state(db, em) if (online and em) else (False, False)
        active_clk = _clk(d.active_email)
        owner_clk = _clk(d.employee_email)
        subj_clk = active_clk if d.active_email else owner_clk
        capturing = bool(online and cap_on and subject and subj_clk[0] and not subj_clk[1])

        # Pairing status - the shared-PC health signal (Visesh, Aug 26). Is the
        # agent capturing the person actually clocked in on THIS machine (a
        # successful localhost pairing), or has it silently fallen back to the
        # enroll owner because the browser could not reach the local agent to
        # bind (127.0.0.1 blocked)?
        #   bound          - the clocked-in user is bound to this PC (pairing worked)
        #   owner_fallback - nobody bound but the OWNER is clocked in, so the agent
        #                    is capturing the owner as a fallback: pairing is NOT
        #                    binding here, and a different person on this PC would
        #                    be mis-attributed to the owner
        #   stale_binding  - someone is bound but is NOT clocked in (a clock-out
        #                    that failed to release the PC)
        #   idle           - online, nobody working on it
        #   offline        - agent not reporting
        if not online:
            pairing = "offline"
        elif d.active_email:
            pairing = "bound" if active_clk[0] else "stale_binding"
        elif d.employee_email and owner_clk[0]:
            pairing = "owner_fallback"
        else:
            pairing = "idle"
        # Since when the person now on it has been on it (the punch that paired).
        since = ""
        if d.active_email:
            _b = (db.query(TimePunch.at)
                  .filter(TimePunch.device_id == d.id, TimePunch.employee_email == d.active_email,
                          TimePunch.voided == 0)
                  .order_by(TimePunch.at.desc()).first())
            since = _b[0] if _b else ""
        out.append({
            "pairingStatus": pairing,
            "id": d.id,
            # Shared = no owner: capture only whoever clocked in on THIS PC.
            "shared": not (d.employee_email or "").strip(),
            "activeSince": since,
            # Someone clocked in from this PC's network without pairing any PC
            # (shared PCs only) - most likely the browser cannot reach the agent.
            "unpairedNearby": bool(online and not d.employee_email and not d.active_email
                                   and d.last_ip and d.last_ip in unpaired),
            # Assigned owner: which Nexus person this PC belongs to (admin-set).
            "email": d.employee_email, "name": _nm(d.employee_email),
            # Who is clocked in on this PC right now (pairing binding).
            "activeEmail": d.active_email or "", "activeName": _nm(d.active_email),
            "label": d.label or "", "deviceName": d.device_name or "", "deviceUser": d.device_user or "",
            "mac": d.mac or "", "platform": d.platform or "", "revoked": bool(d.revoked),
            "agentVersion": d.agent_version or "",
            "lastSeen": d.last_seen_at or "", "createdAt": d.created_at or "",
            # Live status for the admin dot: online/offline + actively capturing.
            "online": online, "capturing": capturing, "secondsSinceSeen": secs,
        })
    return {"devices": out}


@router.get("/agent/devices/{device_id}/usage")
def agent_device_usage(device_id: str, date: str, user: dict = Depends(require_tracking),
                       db: Session = Depends(get_db)):
    """Used By: who was on this computer on `date` (MM/DD on screen, YYYY-MM-DD
    here), clock-in to clock-out, one row per person while nobody else came
    between. computer_usage.py has the rules."""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date or ""):
        raise HTTPException(400, "date must be YYYY-MM-DD")
    if not db.query(AgentDevice).filter(AgentDevice.id == device_id).first():
        raise HTTPException(404, "Device not found")
    import computer_usage
    return {"date": date, "sessions": computer_usage.sessions(db, device_id, date, _is_monitoring_exempt)}


class AssignDeviceIn(BaseModel):
    email: Optional[str] = ""   # "" unassigns (shared PC)


@router.post("/agent/devices/{device_id}/assign")
def agent_assign_device(device_id: str, body: AssignDeviceIn,
                        user: dict = Depends(require_tracking_full), db: Session = Depends(get_db)):
    """Link an enrolled PC to a Nexus person (its assigned owner), or unassign
    with an empty email. The owner must be a real Nexus employee - people pickers
    everywhere resolve against the curated directory, so we validate the same way."""
    dev = db.query(AgentDevice).filter(AgentDevice.id == device_id, AgentDevice.revoked == 0).first()
    if not dev:
        raise HTTPException(404, "Device not found")
    email = (body.email or "").strip().lower()
    if email:
        emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
        if not emp:
            raise HTTPException(400, "Pick a person from the Nexus directory")
    dev.employee_email = email
    db.commit()
    name = ""
    if email:
        e = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
        name = f"{e.first_name} {e.last_name}".strip() if e else ""
    return {"ok": True, "email": email, "name": name}


@router.patch("/agent/devices/{device_id}")
def agent_revoke(device_id: str, user: dict = Depends(require_tracking_full), db: Session = Depends(get_db)):
    dev = db.query(AgentDevice).filter(AgentDevice.id == device_id).first()
    if not dev:
        raise HTTPException(404, "Device not found")
    dev.revoked = 1
    db.commit()
    return {"ok": True}


@router.delete("/agent/devices/{device_id}")
def agent_delete_device(device_id: str, user: dict = Depends(require_tracking_full), db: Session = Depends(get_db)):
    """Hard-delete an enrolled computer's record - for cleaning up a PC that's been
    uninstalled/decommissioned. Distinct from revoke (which just kills the token):
    this removes the row entirely. If the agent is somehow still installed, its next
    checkin 401s (token gone) and it can re-enroll only via the shared key."""
    dev = db.query(AgentDevice).filter(AgentDevice.id == device_id).first()
    if not dev:
        raise HTTPException(404, "Device not found")
    db.delete(dev)
    db.commit()
    return {"ok": True}


# ── Desktop agent: heartbeat, screenshot, app/URL activity ───────────────────
# The Nexus desktop agent authenticates with its device token (get_agent_device)
# - no employee login. It FOLLOWS the punch clock: captures + tracks only while
# the person is clocked in and NOT on break (start on in, pause on break, resume
# on break-end, stop on out). Every gate is enforced here, server-side.

def _punch_state(db: Session, email: str):
    last = (db.query(TimePunch).filter(TimePunch.employee_email == email, TimePunch.voided == 0)
            .order_by(TimePunch.at.desc()).first())
    return bool(last and last.kind != "out"), bool(last and last.kind == "break_start")


def _agent_subject(dev) -> str:
    """The employee this agent's capture belongs to. Prefer the live clock-in
    binding (active_email, shared-PC pairing). But that pairing runs a browser->
    127.0.0.1 call Chrome blocks on unmanaged devices, so fall back to the PC's
    ASSIGNED OWNER (employee_email). One-person-one-PC works off the owner alone;
    a shared PC still uses the live binding whenever pairing succeeded."""
    return (dev.active_email or "").strip() or (dev.employee_email or "").strip()


class AgentCheckinIn(BaseModel):
    device_name: Optional[str] = ""
    device_user: Optional[str] = ""
    mac: Optional[str] = ""
    platform: Optional[str] = ""
    tz_offset_min: Optional[int] = 0
    agent_version: Optional[str] = ""   # agent build, for the coverage version badge + auto-update


@router.post("/agent/checkin")
def agent_checkin(body: AgentCheckinIn, request: Request, dev: AgentDevice = Depends(get_agent_device),
                  db: Session = Depends(get_db)):
    """Heartbeat. Records the machine and tells the agent whether to capture/track
    right now - true only while clocked in, not on break, and policy-enabled."""
    dev.last_seen_at = _now_iso()
    dev.last_ip = (_client_meta(request)[0] or "")[:64]   # the "didn't pair" hint on Computers
    if body.device_name: dev.device_name = body.device_name[:120]
    if body.device_user: dev.device_user = body.device_user[:120]
    if body.mac:         dev.mac = body.mac[:40]
    if body.platform:    dev.platform = body.platform[:20]
    if body.agent_version: dev.agent_version = body.agent_version[:20]
    db.commit()
    # Capture follows the bound employee (pairing) or, when pairing can't run,
    # the PC's assigned owner (see _agent_subject). No subject => nobody to capture.
    active = _agent_subject(dev)
    clocked, on_break = _punch_state(db, active) if active else (False, False)
    pol = _get_policy(db, _company_of(db, active) if active else "")
    # Monitoring-exempt people (leadership) are never captured - by the AGENT too,
    # not just the browser path. Same exemption, one source of truth.
    exempt = _is_monitoring_exempt(db, active) if active else False
    live = bool(active and clocked and not on_break and pol.enabled and not exempt)
    return {"email": active, "sessionId": dev.active_session_id or "",
            "clockedIn": clocked, "onBreak": on_break, "capture": live,
            # Full policy object so the agent respects the real toggles + cadence
            # (applyPolicy reads this). Server still re-gates every upload anyway.
            "policy": _policy_dict(pol),
            # Flat mirrors kept for older agent builds.
            "trackScreens": live and bool(pol.track_screens),
            "trackApps": live and bool(pol.track_windows),
            "intervalMin": max(1, int(pol.interval_minutes or 5)), "randomize": bool(pol.randomize)}


@router.get("/agent/manifest")
def agent_manifest(dev: AgentDevice = Depends(get_agent_device), db: Session = Depends(get_db)):
    """Auto-update manifest for the agent's updater task (device-token auth). Tells
    an installed PC the current target build + where to get it + its sha256. The
    updater only downloads/swaps when `version` is ahead of what the PC runs; an
    empty `version` means auto-update is off, so agents stay where they are.

    Source of truth is the agent_releases table (written by the CI publish step) so a
    release needs NO Azure change and NO restart. Falls back to the NEXUS_AGENT_*
    env vars when no release row exists yet (transition / safety)."""
    rel = (db.query(AgentRelease)
           .filter(AgentRelease.is_current == 1, AgentRelease.version != "")
           .order_by(AgentRelease.published_at.desc()).first())
    if rel:
        return {"version": rel.version, "bundleUrl": rel.bundle_url or "",
                "sha256": rel.sha256 or "", "minVersion": rel.min_version or ""}
    return {
        "version": _AGENT_VERSION,
        "bundleUrl": _AGENT_BUNDLE_URL,
        "sha256": _AGENT_BUNDLE_SHA256,
        "minVersion": _AGENT_MIN_VERSION,
    }


class AgentReleaseIn(BaseModel):
    version: str
    bundle_url: str
    sha256: str = ""
    min_version: Optional[str] = ""
    notes: Optional[str] = ""
    publish_key: str = ""


@router.post("/agent/release")
def agent_publish_release(body: AgentReleaseIn, db: Session = Depends(get_db)):
    """Publish (or roll back to) an agent build - called by the CI pipeline after it
    builds + uploads the bundle. Auth is the shared NEXUS_AGENT_PUBLISH_KEY (no user
    session, so CI can call it). Writes/updates the agent_releases row for this
    version and marks it current; every agent's updater picks it up within ~10 min.
    Idempotent per version (re-publishing the same version just refreshes its url/sha)."""
    if not _AGENT_PUBLISH_KEY:
        raise HTTPException(503, "Agent publishing is not enabled (NEXUS_AGENT_PUBLISH_KEY unset)")
    if not body.publish_key or not secrets.compare_digest(body.publish_key.strip(), _AGENT_PUBLISH_KEY):
        raise HTTPException(403, "Invalid publish key")
    version = (body.version or "").strip()
    if not version:
        raise HTTPException(400, "version is required")
    now = _now_iso()
    # Demote the current release, then upsert this version as the new current.
    db.query(AgentRelease).filter(AgentRelease.is_current == 1).update({AgentRelease.is_current: 0})
    rel = db.query(AgentRelease).filter(AgentRelease.version == version).first()
    if rel:
        rel.bundle_url = (body.bundle_url or "").strip()
        rel.sha256 = (body.sha256 or "").strip()
        rel.min_version = (body.min_version or "").strip()
        rel.notes = (body.notes or "").strip()[:500]
        rel.is_current = 1
        rel.published_by = "ci"
        rel.published_at = now
    else:
        db.add(AgentRelease(id=str(uuid.uuid4()), version=version,
                            bundle_url=(body.bundle_url or "").strip(),
                            sha256=(body.sha256 or "").strip(),
                            min_version=(body.min_version or "").strip(),
                            notes=(body.notes or "").strip()[:500],
                            is_current=1, published_by="ci", published_at=now))
    db.commit()
    return {"ok": True, "version": version, "publishedAt": now}


@router.post("/agent/screenshot")
def agent_screenshot(request: Request, file: UploadFile = File(...),
                     idle_sec: int = Form(0), active_view: str = Form(""),
                     tz_offset_min: int = Form(0),
                     dev: AgentDevice = Depends(get_agent_device), db: Session = Depends(get_db)):
    """Screenshot from the desktop agent - the PC is known from the token, and the
    EMPLOYEE from the device's active clock-in binding (shared-PC safe), re-gated."""
    email = _agent_subject(dev)
    if not email:
        raise HTTPException(409, "No one is clocked in on this PC - capture paused.")
    if _is_monitoring_exempt(db, email):
        raise HTTPException(409, "This person is exempt from monitoring - capture off.")
    clocked, on_break = _punch_state(db, email)
    if not clocked or on_break:
        raise HTTPException(409, "Not on a live shift - capture paused.")
    pol = _get_policy(db, _company_of(db, email))
    if not (pol.enabled and pol.track_screens):
        raise HTTPException(409, "Screen capture is disabled by policy.")
    row = _store_shot(db, email, file.file.read(), idle_sec, active_view, tz_offset_min,
                      session_id=dev.active_session_id or "", device_id=dev.id)
    return {"ok": True, "id": row.id}


class ActivitySeg(BaseModel):
    app: Optional[str] = ""
    title: Optional[str] = ""
    domain: Optional[str] = ""
    seconds: int = 0


class StretchIn(BaseModel):
    """One idle / unusual / offline stretch the agent is reporting
    (agent_stretches.py). `id` is the agent's own, stable while it lasts."""
    id: str = ""
    kind: str = ""
    started_at: str = ""
    ended_at: str = ""
    closed: Optional[bool] = False
    detail: Optional[dict] = None


class ActivityIn(BaseModel):
    segments: List[ActivitySeg] = []
    active_pct: int = 0
    tz_offset_min: Optional[int] = 0
    stretches: List[StretchIn] = []


def _layered_ratings(db: Session):
    """(organization ratings, {company id: that company's own ratings}) -
    a company's own rating wins over the organization's (Neil, 12/07/2026)."""
    from models import AppRatingCompany
    base = {r.key: r.rating for r in db.query(AppRating).all()}
    per = {}
    for r in db.query(AppRatingCompany).all():
        per.setdefault(r.company_id or "", {})[r.key] = r.rating
    return base, per


def _rating_of(base: dict, per: dict, company: str, domain: str, app: str) -> str:
    """The rating for one row: the domain before the app, the person's
    company before the organization; "" when nobody has rated it."""
    own = per.get(company or "") or {}
    for key in ((domain or "").lower(), (app or "").lower()):
        if key and key in own:
            return own[key]
        if key and key in base:
            return base[key]
    return ""


@router.post("/agent/activity")
def agent_activity(body: ActivityIn, dev: AgentDevice = Depends(get_agent_device),
                   db: Session = Depends(get_db)):
    """App / website usage samples (seconds per foreground app + the browser's
    HOSTNAME), tagged with the productivity rating, plus the agent's idle /
    unusual / offline stretches. Kept only during a live shift."""
    import agent_stretches
    email = _agent_subject(dev)   # bound employee, or the assigned owner if unpaired
    if not email:
        return {"ok": True, "skipped": "no active session on this PC"}
    if _is_monitoring_exempt(db, email):
        return {"ok": True, "skipped": "monitoring-exempt"}
    clocked, on_break = _punch_state(db, email)
    if not clocked or on_break:
        return {"ok": True, "skipped": "not on a live shift"}
    company = _company_of(db, email)
    pol = _get_policy(db, company)
    if not pol.enabled:
        return {"ok": True, "skipped": "monitoring off"}
    tz = body.tz_offset_min or 0
    written = {"segments": 0, "stretches": 0}
    # Stretches come from the activity level, so they follow track_input -
    # with window titles off they still count (Neil, 12/07/2026).
    if pol.track_input and body.stretches:
        rows = agent_stretches.upsert(db, device_id=dev.id, email=email, stretches=body.stretches,
                                      tz_offset_min=tz)
        written["stretches"] = len(rows)
        for day in sorted({r.local_date for r in rows if r.kind == "idle"}):
            agent_stretches.idle_bell(db, email=email, local_date=day,
                                      alert_min=int(pol.idle_alert_min if pol.idle_alert_min is not None else 45))
    if pol.track_windows and body.segments:
        now = _now_iso()
        ld = _local_date(now, tz)
        pct = max(0, min(100, int(body.active_pct or 0)))
        base, per = _layered_ratings(db)
        sites_on = pol.track_sites is None or bool(pol.track_sites)
        # The task whose timer is running now (Time on Tasks): what was on
        # screen while it ran is attributed to it.
        from models import TaskTimeEntry
        running = (db.query(TaskTimeEntry.task_id)
                   .filter(TaskTimeEntry.person_email == email, TaskTimeEntry.ended_at == "").first())
        task_id = (running[0] if running else "") or ""
        for s in body.segments[:300]:
            if not s.seconds or s.seconds <= 0:
                continue
            dom = agent_stretches.clean_host(s.domain) if sites_on else ""
            appn = (s.app or "Unknown")[:120]
            db.add(AgentActivity(id=str(uuid.uuid4()), employee_email=email, local_date=ld, at=now,
                                 app=appn, title=(s.title or "")[:200], domain=dom,
                                 category=_rating_of(base, per, company, dom, appn),
                                 seconds=int(s.seconds), active_pct=pct, task_id=task_id))
            written["segments"] += 1
    db.commit()
    return {"ok": True, **written}


# ── Live screen view: on-demand WebRTC signaling ─────────────────────────────
# A manager watches a clocked-in employee's screen in real time. One LiveSession
# row is BOTH the signaling mailbox (offer/answer SDP relayed through it, since
# the browser can't reach the agent over localhost) AND the audit trail. Media
# flows peer-to-peer (Cloudflare TURN), never through here. Two sides: the VIEWER
# drives with Microsoft auth; the AGENT answers with its device token. Every gate
# that pauses capture (off-shift, on break, exempt) also blocks/ends a live view.

def _live_now() -> datetime:
    return datetime.now(timezone.utc)


def _live_fresh(iso: str) -> bool:
    dt = _parse_iso(iso) if iso else None
    if dt is None:
        return False
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return (_live_now() - dt).total_seconds() <= _LIVE_TTL_SEC


def _subject_state(db: Session, email: str) -> str:
    """Whether `email` may be live-viewed right now: live | on_break | offline.
    Mirrors the screenshot capture gates exactly."""
    if not email or _is_monitoring_exempt(db, email):
        return "offline"
    if not (_get_policy(db, _company_of(db, email)).enabled):
        return "offline"
    clocked, on_break = _punch_state(db, email)
    if not clocked:
        return "offline"
    return "on_break" if on_break else "live"


def _display_name(db: Session, email: str) -> str:
    """First + last name for the consent prompt - never a raw email. Falls back to
    a title-cased guess from the address's local part for accounts not yet in the
    People directory."""
    em = (email or "").strip().lower()
    e = db.query(NexusEmployee).filter(NexusEmployee.work_email == em).first()
    if e:
        name = f"{e.first_name or ''} {e.last_name or ''}".strip()
        if name:
            return name
    return " ".join(p.capitalize() for p in em.split("@")[0].replace("_", ".").split(".") if p) or "IT"


_CONTROL_REQUEST_TTL_SEC = 75   # unanswered consent prompt expires (agent auto-declines at 60s)


def _control_expire(db: Session, s):
    """A control request nobody answered (agent offline, employee walked away)
    quietly lapses so the viewer's button resets and a stale prompt can't be
    accepted minutes later."""
    if s.control_state == "requested" and not _live_fresh_within(s.control_requested_at, _CONTROL_REQUEST_TTL_SEC):
        s.control_state = ""
        s.control_ended_reason = "request_expired"
        db.commit()
        # Consent-first assist sessions never fall back to a passive view - an
        # unanswered request ends the whole thing, same as an explicit decline.
        if s.purpose == "assist":
            _live_end(db, s, "request_expired")


def _live_fresh_within(iso: str, ttl: int) -> bool:
    dt = _parse_iso(iso) if iso else None
    if dt is None:
        return False
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return (_live_now() - dt).total_seconds() <= ttl


def _control_end(db: Session, s, reason: str):
    if s.control_state in ("requested", "active"):
        s.control_state = "ended" if s.control_state == "active" else ""
        s.control_ended_at = _now_iso()
        s.control_ended_reason = reason
        db.commit()


def _live_end(db: Session, s, reason: str):
    if s.state != "ended":
        # Control never outlives its session: clock-out, break, a closed tab or a
        # dead agent all tear down input injection along with the stream.
        if s.control_state in ("requested", "active"):
            s.control_state = "ended" if s.control_state == "active" else ""
            s.control_ended_at = _now_iso()
            s.control_ended_reason = "session_ended"
        s.state = "ended"
        s.ended_at = _now_iso()
        s.ended_reason = reason
        db.commit()


def _online_device_for(db: Session, email: str):
    """The freshest non-revoked agent device whose subject is `email`, if its last
    heartbeat is recent enough to be considered online."""
    dev = (db.query(AgentDevice)
           .filter(AgentDevice.revoked == 0,
                   (AgentDevice.employee_email == email) | (AgentDevice.active_email == email))
           .order_by(AgentDevice.last_seen_at.desc()).first())
    if not dev:
        return None
    dt = _parse_iso(dev.last_seen_at) if dev.last_seen_at else None
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dev if (_live_now() - dt).total_seconds() <= _AGENT_FRESH_SEC else None


class LiveRequestIn(BaseModel):
    email: str
    fps: Optional[int] = 60
    # '' = disclosed monitoring (default, Workforce Analytics roster) - view
    # starts immediately. 'assist' = ticket-launched Screen Share: consent-
    # first, no view until the employee accepts a control prompt shown the
    # moment their agent picks this session up (see agent_live_pending /
    # desktop-agent/src/live.js). Requires the same "full" grant
    # live_control_request already requires for taking control, since an
    # assist request effectively asks for control from the start.
    purpose: Optional[str] = ""


@router.post("/live/request")
def live_request(body: LiveRequestIn, user: dict = Depends(require_tracking),
                 db: Session = Depends(get_db)):
    """Viewer asks to watch `email`. Returns a session + TURN creds when the person
    is clocked in with an online agent; otherwise the reason (offline / on_break /
    no agent) so the viewer can show the right placeholder instead of a black feed."""
    if not _LIVE_ENABLED:
        raise HTTPException(503, "Live view is not configured on this server.")
    purpose = "assist" if (body.purpose or "").strip().lower() == "assist" else ""
    if purpose == "assist" and user["level"] < _LEVELS["administrator"] \
            and _module_level(user["email"], "employee-tracking", db) < _MODULE_LEVEL_RANK["full"]:
        raise HTTPException(403, "Insufficient permissions")
    email = (body.email or "").strip().lower()
    if "@" not in email:
        raise HTTPException(400, "A valid employee email is required")
    if _is_monitoring_exempt(db, email):
        raise HTTPException(403, "This person is exempt from monitoring.")
    subj = _subject_state(db, email)
    if subj != "live":
        # on_break / offline: nothing to stream. The frozen last frame + label is
        # rendered by the viewer from the existing screenshots, so no session here.
        return {"ok": False, "subjectState": subj}
    dev = _online_device_for(db, email)
    if not dev:
        return {"ok": False, "subjectState": "offline", "reason": "no_agent"}
    # Retire any earlier session this viewer had for this person, then open one.
    for old in (db.query(LiveSession)
                .filter(LiveSession.viewer_email == user["email"],
                        LiveSession.employee_email == email, LiveSession.state != "ended").all()):
        _live_end(db, old, "superseded")
    if purpose == "assist":
        _check_no_other_controller(db, dev.id, "")
    now = _now_iso()
    fps = 30 if int(body.fps or 60) <= 30 else 60
    s = LiveSession(id=str(uuid.uuid4()), device_id=dev.id, employee_email=email,
                    viewer_email=user["email"], state="requested", fps=fps,
                    created_at=now, updated_at=now, viewer_seen=now, purpose=purpose)
    if purpose == "assist":
        # Consent is requested from the moment the session exists, not after a
        # separate "connected -> click Request Control" step - the agent shows
        # the prompt as soon as it picks this session up, before any capture.
        s.control_state = "requested"
        s.control_requester_name = _display_name(db, user["email"])
        s.control_requested_at = now
    db.add(s)
    db.commit()
    return {"ok": True, "sessionId": s.id, "subjectState": "live", "fps": fps,
            "iceServers": _live_ice_servers()}


@router.get("/live/{sid}")
def live_poll(sid: str, user: dict = Depends(require_tracking), db: Session = Depends(get_db)):
    """Viewer poll: bumps the viewer heartbeat, returns the agent's offer once ready,
    and ends the session if the subject left their shift or the agent went dark."""
    s = db.query(LiveSession).filter(LiveSession.id == sid).first()
    if not s or s.viewer_email != user["email"]:
        raise HTTPException(404, "No such live session")
    s.viewer_seen = _now_iso()
    db.commit()
    if s.state != "ended":
        subj = _subject_state(db, s.employee_email)
        if subj != "live":
            _live_end(db, s, f"subject_{subj}")
        elif s.state in ("offering", "connected") and not _live_fresh(s.agent_seen):
            _live_end(db, s, "agent_lost")
        else:
            _control_expire(db, s)
    return {"state": s.state, "offerSdp": s.offer_sdp or "",
            "endedReason": s.ended_reason, "fps": s.fps,
            "controlState": s.control_state or "",
            "controlEndedReason": s.control_ended_reason or ""}


class LiveSdpIn(BaseModel):
    sdp: str


@router.post("/live/{sid}/answer")
def live_answer(sid: str, body: LiveSdpIn, user: dict = Depends(require_tracking),
                db: Session = Depends(get_db)):
    """Viewer returns its WebRTC answer; the agent picks it up and media connects."""
    s = db.query(LiveSession).filter(LiveSession.id == sid).first()
    if not s or s.viewer_email != user["email"]:
        raise HTTPException(404, "No such live session")
    if s.state != "offering":
        raise HTTPException(409, f"Session is {s.state}, not awaiting an answer")
    s.answer_sdp = body.sdp or ""
    s.state = "connected"
    s.viewer_seen = s.updated_at = _now_iso()
    db.commit()
    return {"ok": True}


@router.post("/live/{sid}/end")
def live_end(sid: str, user: dict = Depends(require_tracking), db: Session = Depends(get_db)):
    """Viewer closes the feed. The agent sees 'ended' on its next poll and stops
    sharing (and drops the tray 'Live view active' indicator)."""
    s = db.query(LiveSession).filter(LiveSession.id == sid).first()
    if not s or s.viewer_email != user["email"]:
        raise HTTPException(404, "No such live session")
    _live_end(db, s, "viewer_closed")
    return {"ok": True}


# ── Attended remote control (IT support) ─────────────────────────────────────
# Layered on a connected live-view session. The flow is consent-first: the viewer
# REQUESTS control, the agent shows the employee an Accept/Decline prompt, and no
# input is ever injected unless the employee accepted AND the server says the
# session is still active. Either side ends it instantly; every transition is
# stamped on the LiveSession row as the audit record.

# One controller per PC. Many admins can WATCH the same screen, but only one
# may drive it - two people injecting input at once would fight over the
# mouse/keyboard. If another live session on this device already holds or is
# requesting control, raise with a clear message naming who, and re-check the
# freshness so a dead viewer's stale lock can't wedge the machine forever.
# Shared by live_control_request (normal monitor-then-control flow) and
# live_request's assist path (which requests control from the moment the
# session is created).
def _check_no_other_controller(db: Session, device_id: str, session_id: str):
    if not device_id:
        return
    others = (db.query(LiveSession)
              .filter(LiveSession.device_id == device_id, LiveSession.id != session_id,
                      LiveSession.state != "ended",
                      LiveSession.control_state.in_(("requested", "active"))).all())
    for o in others:
        _control_expire(db, o)
        if o.control_state == "active" and not _live_fresh(o.viewer_seen):
            _control_end(db, o, "controller_gone")
            _live_end(db, o, "viewer_gone")
        if o.control_state in ("requested", "active"):
            who = o.control_requester_name or _display_name(db, o.viewer_email)
            verb = "is controlling" if o.control_state == "active" else "is requesting control of"
            raise HTTPException(409, f"{who} {verb} this computer. Only one person can control a PC at a time.")


@router.post("/live/{sid}/control/request")
def live_control_request(sid: str, user: dict = Depends(require_tracking_full),
                         db: Session = Depends(get_db)):
    s = db.query(LiveSession).filter(LiveSession.id == sid).first()
    if not s or s.viewer_email != user["email"]:
        raise HTTPException(404, "No such live session")
    if s.state != "connected":
        raise HTTPException(409, "Live view must be connected before requesting control.")
    if s.control_state == "active":
        raise HTTPException(409, "Control is already active.")
    if s.control_state == "requested":
        raise HTTPException(409, "A control request is already waiting.")
    _check_no_other_controller(db, s.device_id, s.id)
    s.control_state = "requested"
    s.control_requester_name = _display_name(db, user["email"])
    s.control_requested_at = _now_iso()
    s.control_responded_at = s.control_ended_at = s.control_ended_reason = ""
    s.viewer_seen = s.updated_at = _now_iso()
    db.commit()
    return {"ok": True, "controlState": s.control_state}


@router.post("/live/{sid}/control/cancel")
def live_control_cancel(sid: str, user: dict = Depends(require_tracking),
                        db: Session = Depends(get_db)):
    s = db.query(LiveSession).filter(LiveSession.id == sid).first()
    if not s or s.viewer_email != user["email"]:
        raise HTTPException(404, "No such live session")
    if s.control_state == "requested":
        s.control_state = ""
        s.control_ended_reason = "viewer_canceled"
        s.updated_at = _now_iso()
        db.commit()
    return {"ok": True, "controlState": s.control_state}


@router.post("/live/{sid}/control/end")
def live_control_end(sid: str, user: dict = Depends(require_tracking),
                     db: Session = Depends(get_db)):
    s = db.query(LiveSession).filter(LiveSession.id == sid).first()
    if not s or s.viewer_email != user["email"]:
        raise HTTPException(404, "No such live session")
    _control_end(db, s, "viewer_ended")
    return {"ok": True, "controlState": s.control_state}


@router.get("/live-presence")
def live_presence(user: dict = Depends(require_tracking), db: Session = Depends(get_db)):
    # NOTE the path is "/live-presence", NOT "/live/presence": the latter is
    # shadowed by the "/live/{sid}" viewer-poll route (FastAPI would read
    # "presence" as a session id and 404), which silently broke the coverage eye.
    """Who is WATCHING and who is CONTROLLING each screen right now, for the Live
    Coverage presence badges (the eye + viewer count, and the wrench = who's giving
    remote support). Derived from live sessions whose VIEWER side is still fresh -
    a closed tab drops off within the heartbeat TTL. Keyed by watched email; each
    watcher/controller carries a display name (never a raw email) so the UI can
    render a name + Nexus avatar."""
    out, names = {}, {}

    def nm(email):
        if email not in names:
            names[email] = _display_name(db, email)
        return names[email]

    for s in db.query(LiveSession).filter(LiveSession.state != "ended").all():
        if not _live_fresh(s.viewer_seen):
            continue
        e = (s.employee_email or "").lower()
        if not e:
            continue
        entry = out.setdefault(e, {"watchers": [], "controller": None})
        if s.state in ("requested", "offering", "connected") and \
                not any(w["email"] == s.viewer_email for w in entry["watchers"]):
            entry["watchers"].append({"email": s.viewer_email, "name": nm(s.viewer_email)})
        if s.control_state == "active":
            entry["controller"] = {"email": s.viewer_email, "name": nm(s.viewer_email)}
    return {"bySubject": out}


class AgentControlIn(BaseModel):
    action: str   # accept | decline | end


@router.post("/agent/live/{sid}/control")
def agent_live_control(sid: str, body: AgentControlIn, dev: AgentDevice = Depends(get_agent_device),
                       db: Session = Depends(get_db)):
    """The employee's side of the consent flow, authenticated by the device token:
    accept/decline the prompt, or end an active control session from the banner."""
    s = db.query(LiveSession).filter(LiveSession.id == sid, LiveSession.device_id == dev.id).first()
    if not s:
        raise HTTPException(404, "No such live session")
    action = (body.action or "").strip().lower()
    now = _now_iso()
    if action == "accept":
        if s.control_state != "requested":
            raise HTTPException(409, f"Control is {s.control_state or 'not requested'}")
        s.control_state = "active"
        s.control_responded_at = now
    elif action == "decline":
        if s.control_state != "requested":
            raise HTTPException(409, f"Control is {s.control_state or 'not requested'}")
        s.control_state = "declined"
        s.control_responded_at = now
        s.control_ended_reason = "declined"
    elif action == "end":
        if s.control_state == "active":
            s.control_state = "ended"
            s.control_ended_at = now
            s.control_ended_reason = "employee_ended"
    else:
        raise HTTPException(400, "action must be accept, decline or end")
    s.agent_seen = s.updated_at = now
    db.commit()
    # Consent-first assist sessions never fall back to a passive view - a
    # decline, or the employee ending an active session, ends the whole
    # thing (accept does not: capture starts right after, agent-side).
    if s.purpose == "assist" and action == "decline":
        _live_end(db, s, "assist_declined")
    elif s.purpose == "assist" and action == "end":
        _live_end(db, s, "assist_ended")
    return {"ok": True, "controlState": s.control_state}


@router.get("/agent/live/pending")
def agent_live_pending(dev: AgentDevice = Depends(get_agent_device), db: Session = Depends(get_db)):
    """Agent poll: is a manager waiting to watch this PC? Returns the session to
    answer (with TURN creds), or nothing. Re-gates on the live shift, so a request
    that arrived just as the person clocked out / took a break never starts."""
    if not _LIVE_ENABLED:
        return {"session": None}
    s = (db.query(LiveSession)
         .filter(LiveSession.device_id == dev.id, LiveSession.state == "requested")
         .order_by(LiveSession.created_at.desc()).first())
    if not s:
        return {"session": None}
    if not _live_fresh(s.viewer_seen):
        _live_end(db, s, "viewer_gone"); return {"session": None}
    if _subject_state(db, s.employee_email) != "live":
        _live_end(db, s, "not_live"); return {"session": None}
    s.agent_seen = _now_iso()
    db.commit()
    return {"session": {"id": s.id, "fps": s.fps, "iceServers": _live_ice_servers(),
                         "purpose": s.purpose or "", "requesterName": s.control_requester_name or ""}}


@router.post("/agent/live/{sid}/offer")
def agent_live_offer(sid: str, body: LiveSdpIn, dev: AgentDevice = Depends(get_agent_device),
                     db: Session = Depends(get_db)):
    """Agent posts its screen-capture offer for the viewer to answer."""
    s = db.query(LiveSession).filter(LiveSession.id == sid, LiveSession.device_id == dev.id).first()
    if not s:
        raise HTTPException(404, "No such live session")
    if s.state not in ("requested", "offering"):
        raise HTTPException(409, f"Session is {s.state}")
    s.offer_sdp = body.sdp or ""
    s.state = "offering"
    s.agent_seen = s.updated_at = _now_iso()
    db.commit()
    return {"ok": True}


@router.get("/agent/live/{sid}")
def agent_live_poll(sid: str, dev: AgentDevice = Depends(get_agent_device), db: Session = Depends(get_db)):
    """Agent poll during a session: bumps the agent heartbeat, hands back the
    viewer's answer once ready, and reports 'ended' (subject left, viewer closed,
    or viewer went dark) so the agent tears the stream down."""
    s = db.query(LiveSession).filter(LiveSession.id == sid, LiveSession.device_id == dev.id).first()
    if not s:
        raise HTTPException(404, "No such live session")
    s.agent_seen = _now_iso()
    db.commit()
    if s.state != "ended":
        if _subject_state(db, s.employee_email) != "live":
            _live_end(db, s, "subject_left")
        elif not _live_fresh(s.viewer_seen):
            _live_end(db, s, "viewer_gone")
        else:
            _control_expire(db, s)
    return {"state": s.state, "answerSdp": s.answer_sdp or "", "endedReason": s.ended_reason,
            "controlState": s.control_state or "",
            "requesterName": s.control_requester_name or ""}


# ── Insights dashboard: Top Apps / Top Websites / activity (manager + HR) ────

@router.get("/insights")
def insights(email: str = "", start: str = "", end: str = "", tz: int = 0,
             user: dict = Depends(require_tracking_read), db: Session = Depends(get_db)):
    """Top apps, top websites, active-vs-idle, productivity split, an hourly
    activity strip and (team view) a per-member leaderboard over [start,end]. `tz`
    is the client's getTimezoneOffset() minutes - used to bucket the hourly strip
    in the viewer's local time."""
    em = (email or "").strip().lower()
    scope = _visible_emails(db, user)
    empty = {"totalSec": 0, "activeSec": 0, "idleSec": 0, "activePct": 0, "prodPct": 0,
             "topApps": [], "topSites": [], "byCategory": {"productive": 0, "neutral": 0, "unproductive": 0},
             "hourly": [{"hour": h, "activeSec": 0, "totalSec": 0} for h in range(24)],
             "byMember": [], "log": []}
    q = db.query(AgentActivity)
    if em:
        if scope is not None and em not in scope and em != user["email"].lower():
            raise HTTPException(403, "Outside your team")
        q = q.filter(AgentActivity.employee_email == em)
    elif scope is not None:
        if not scope:
            return empty
        q = q.filter(AgentActivity.employee_email.in_(scope))
    if start: q = q.filter(AgentActivity.local_date >= start)
    if end:   q = q.filter(AgentActivity.local_date <= end)
    rows = q.all()
    # Rate each row LIVE against the current classification (domain wins over app,
    # the person's company over the organization - 12/07/2026), so tagging an
    # app/site recolors its history immediately - not frozen at capture.
    base, per = _layered_ratings(db)
    comp = {(e.work_email or "").lower(): (e.company or "")
            for e in db.query(NexusEmployee.work_email, NexusEmployee.company).all() if e.work_email}
    def _rate(r):
        return _rating_of(base, per, comp.get(r.employee_email, ""), r.domain, r.app) or "neutral"
    ratings = base
    unrated = {}   # key -> [kind, seconds] for apps / sites nobody has rated yet
    for r in rows:
        if _rating_of(base, per, comp.get(r.employee_email, ""), r.domain, r.app):
            continue
        k, kind = ((r.domain, "domain") if r.domain else ((r.app or "Unknown"), "app"))
        u = unrated.setdefault(k.lower(), [kind, 0, k])
        u[1] += r.seconds or 0
    apps, sites = {}, {}
    cats = {"productive": 0, "neutral": 0, "unproductive": 0}
    hourly = [[0, 0] for _ in range(24)]   # [activeSec, totalSec] per LOCAL hour
    per_member = {}                         # email -> [total, active, productive]
    total = active = 0
    for r in rows:
        sec = r.seconds or 0
        a = int(sec * (r.active_pct or 0) / 100)
        total += sec; active += a
        apps[r.app or "Unknown"] = apps.get(r.app or "Unknown", 0) + sec
        if r.domain:
            sites[r.domain] = sites.get(r.domain, 0) + sec
        cat = _rate(r)
        if cat not in cats: cat = "neutral"
        cats[cat] += sec
        t = _parse_iso(r.at)
        if t is not None:
            lh = (t - timedelta(minutes=tz)).hour
            hourly[lh][0] += a; hourly[lh][1] += sec
        m = per_member.setdefault(r.employee_email, [0, 0, 0])
        m[0] += sec; m[1] += a
        if cat == "productive": m[2] += sec
    names = {e.work_email: f"{e.first_name} {e.last_name}".strip() for e in db.query(NexusEmployee).all() if e.work_email}
    def pct(part): return round(part * 100 / total) if total else 0
    by_member = sorted(
        ({"email": k, "name": names.get(k, k) or k, "totalSec": v[0], "activeSec": v[1],
          "activePct": round(v[1] * 100 / v[0]) if v[0] else 0,
          "prodPct": round(v[2] * 100 / v[0]) if v[0] else 0} for k, v in per_member.items()),
        key=lambda x: -x["totalSec"])
    return {
        "totalSec": total, "activeSec": active, "idleSec": max(0, total - active),
        "activePct": pct(active), "prodPct": pct(cats["productive"]),
        "topApps": [{"name": a, "seconds": s, "pct": pct(s), "rating": ratings.get(a.lower(), "")}
                    for a, s in sorted(apps.items(), key=lambda x: -x[1])[:8]],
        "topSites": [{"name": d, "seconds": s, "pct": pct(s), "rating": ratings.get(d, "")}
                     for d, s in sorted(sites.items(), key=lambda x: -x[1])[:8]],
        "byCategory": cats,
        "hourly": [{"hour": h, "activeSec": hourly[h][0], "totalSec": hourly[h][1]} for h in range(24)],
        "byMember": by_member if not em else [],
        "log": [{"at": r.at, "name": names.get(r.employee_email, r.employee_email), "app": r.app,
                 "title": r.title, "domain": r.domain, "seconds": r.seconds, "activePct": r.active_pct,
                 "category": _rate(r)} for r in sorted(rows, key=lambda r: r.at, reverse=True)[:80]],
        # Most time first, so the ratings that matter get set first (12/07/2026).
        "unrated": [{"key": k, "kind": v[0], "label": v[2], "seconds": v[1]}
                    for k, v in sorted(unrated.items(), key=lambda x: -x[1][1])[:15]],
        # One person's idle / unusual / offline stretches (agent_stretches.py).
        "stretches": _person_stretches(db, em, start, end) if em else [],
    }


def _person_stretches(db: Session, email: str, start: str, end: str) -> list:
    import agent_stretches
    return agent_stretches.for_person(db, email, start, end)


@router.get("/ratings")
def list_ratings(company_id: str = "", user: dict = Depends(require_tracking_read), db: Session = Depends(get_db)):
    """The organization's ratings; with `company_id`, that company's view -
    its own ratings marked `own`, the rest inherited (Neil, 12/07/2026)."""
    from models import AppRatingCompany
    rows = {r.key: {"key": r.key, "kind": r.kind, "label": r.label or r.key, "rating": r.rating, "own": False}
            for r in db.query(AppRating).order_by(AppRating.key).all()}
    if company_id:
        _require_company_tracking_scope(user, company_id, db)
        for r in db.query(AppRatingCompany).filter(AppRatingCompany.company_id == company_id).all():
            rows[r.key] = {"key": r.key, "kind": r.kind, "label": r.label or r.key, "rating": r.rating,
                           "own": True, "orgRating": (rows.get(r.key) or {}).get("rating", "")}
    return sorted(rows.values(), key=lambda x: x["key"])


class RatingIn(BaseModel):
    key: str
    kind: Optional[str] = "app"
    label: Optional[str] = ""
    rating: str = "neutral"
    company_id: Optional[str] = ""   # set = that company's own rating; "" = the organization's


@router.put("/ratings")
def set_rating(body: RatingIn, user: dict = Depends(require_tracking_read_write), db: Session = Depends(get_db)):
    key = (body.key or "").strip().lower()
    if not key:
        raise HTTPException(400, "key is required")
    if body.company_id:
        from models import AppRatingCompany
        _require_company_tracking_scope(user, body.company_id, db)
        rid = f"{body.company_id}:{key}"[:200]
        own = db.query(AppRatingCompany).filter(AppRatingCompany.id == rid).first()
        if own is None:
            own = AppRatingCompany(id=rid, company_id=body.company_id, key=key)
            db.add(own)
        own.kind = body.kind if body.kind in ("app", "domain") else "app"
        own.label = (body.label or key)[:120]
        own.rating = body.rating if body.rating in ("productive", "neutral", "unproductive") else "neutral"
        own.updated_by, own.updated_at = user["email"], _now_iso()
        db.commit()
        return {"ok": True, "rating": own.rating, "own": True}
    # The organization's rating counts for every company (01/01/2027).
    if _tracking_companies(user, db) is not None:
        raise HTTPException(403, "This rating applies to every company. Pick your company to rate it for your own.")
    row = db.query(AppRating).filter(AppRating.key == key).first()
    if not row:
        row = AppRating(key=key)
        db.add(row)
    row.kind = body.kind if body.kind in ("app", "domain") else "app"
    row.label = (body.label or key)[:120]
    row.rating = body.rating if body.rating in ("productive", "neutral", "unproductive") else "neutral"
    row.updated_by = user["email"]
    row.updated_at = _now_iso()
    db.commit()
    return {"ok": True, "rating": row.rating}


@router.delete("/ratings/company/{company_id}/{key}")
def clear_company_rating(company_id: str, key: str, user: dict = Depends(require_tracking_read_write),
                         db: Session = Depends(get_db)):
    """Use the organization's rating again for this company."""
    from models import AppRatingCompany
    _require_company_tracking_scope(user, company_id, db)
    db.query(AppRatingCompany).filter(AppRatingCompany.id == f"{company_id}:{(key or '').strip().lower()}"[:200]) \
        .delete(synchronize_session=False)
    db.commit()
    return {"ok": True}


# ── Field-worker location tracking (native app, clocked-in only) ─────────────
# Periodic location pings across a shift for on-site crews. The phone is a
# native Capacitor app enrolled with the SAME X-Agent-Token model as the desktop
# agent (get_agent_device) - no Microsoft login on the phone. Tracking runs ONLY
# while clocked in AND only after a live consent row exists; both are enforced
# here (server-side), not merely by the device choosing to stop.

_TRACK_INTERVAL_SEC   = 300     # target ping cadence (~5 min)
_TRACK_DISTANCE_M     = 100     # …or when moved this far, whichever comes first
_TRACK_RETENTION_DAYS = 90      # raw pings purged after this window (daily job)
_TRACK_IDLE_STOP_SEC  = 1800    # a session with no ping for this long is auto-closed (idle)
_CONSENT_VERSION      = "2026-07-08"


def _live_consent(db: Session, email: str) -> Optional[TrackConsent]:
    return (db.query(TrackConsent)
            .filter(TrackConsent.employee_email == email, TrackConsent.granted == 1)
            .order_by(TrackConsent.granted_at.desc()).first())


def _open_session(db: Session, email: str) -> Optional[TrackSession]:
    return (db.query(TrackSession)
            .filter(TrackSession.employee_email == email, TrackSession.ended_at == "")
            .order_by(TrackSession.started_at.desc()).first())


# The signed-in iPhone app (Sagar, 12/30/2026) tracks through the
# /track/me/... twins below with the person's Microsoft login instead of an
# enrolled device token. Its sessions carry this in TrackSession.device_id
# (an enrolled phone's is its agent_devices.id, the web trail's is "web").
# Everything else is the same code: the 30-minute idle close in /track/live
# and the close at clock-out (close_track_session) go by the person, not
# the device, so an app session ends exactly like a device one.
TRACK_APP_DEVICE_ID = "ios-app"


def _new_session_for(db: Session, email: str, device_id: str) -> TrackSession:
    consent = _live_consent(db, email)
    now = _now_iso()
    sess = TrackSession(id=str(uuid.uuid4()), employee_email=email, device_id=device_id,
                        consent_id=consent.id if consent else "", started_at=now, created_at=now)
    db.add(sess)
    db.flush()
    return sess


def _new_session(db: Session, dev: AgentDevice) -> TrackSession:
    return _new_session_for(db, dev.employee_email, dev.id)


def close_track_session(db: Session, email: str, reason: str):
    """Close any open tracking session for an employee - called on clock-out so
    the session (which IS the shift) never outlives the shift."""
    sess = _open_session(db, email)
    if sess:
        sess.ended_at = _now_iso()
        sess.ended_reason = reason


class ConsentIn(BaseModel):
    granted: bool = True


# The tracking steps, each taking (db, email[, device_id]) so the enrolled
# device's routes (X-Agent-Token) and the signed-in app's /track/me/...
# twins run the SAME code (Sagar, 12/30/2026).

def _track_consent_for(db: Session, email: str, granted: bool, ip: str, ua: str) -> dict:
    now = _now_iso()
    if granted:
        row = TrackConsent(id=str(uuid.uuid4()), employee_email=email, granted=1,
                           granted_at=now, text_version=_CONSENT_VERSION,
                           ip=ip, user_agent=ua, created_at=now)
        db.add(row)
        db.commit()
        return {"consentId": row.id, "granted": True, "version": _CONSENT_VERSION}
    live = _live_consent(db, email)
    if live:
        live.granted = 0
        live.revoked_at = now
    close_track_session(db, email, "manual")
    db.commit()
    return {"granted": False}


def _track_config_for(db: Session, email: str) -> dict:
    return {
        "intervalSec": _TRACK_INTERVAL_SEC, "distanceM": _TRACK_DISTANCE_M,
        "consentVersion": _CONSENT_VERSION,
        "hasConsent": _live_consent(db, email) is not None,
        "clockedIn": _clocked_in(db, email), "email": email,
    }


def _track_start_for(db: Session, email: str, device_id: str) -> dict:
    if _live_consent(db, email) is None:
        raise HTTPException(403, "Location tracking needs your consent first.")
    if not _clocked_in(db, email):
        raise HTTPException(409, "Not clocked in - tracking only runs during a shift.")
    sess = _open_session(db, email) or _new_session_for(db, email, device_id)
    db.commit()
    return {"sessionId": sess.id, "intervalSec": _TRACK_INTERVAL_SEC, "distanceM": _TRACK_DISTANCE_M}


def _track_ping_for(db: Session, email: str, device_id: str, pings: list) -> dict:
    if _live_consent(db, email) is None:
        raise HTTPException(403, "No tracking consent on file.")
    if not _clocked_in(db, email):
        # Clocked out while the device still held buffered pings - close the
        # session and drop them. Off-shift location is never stored.
        close_track_session(db, email, "clock_out")
        db.commit()
        raise HTTPException(409, "Not clocked in - tracking stopped.")
    sess = _open_session(db, email) or _new_session_for(db, email, device_id)
    stored = 0
    for p in pings[:500]:
        if not (p.lat or "").strip() or not (p.lng or "").strip():
            continue
        at = (p.at or "").strip()[:19] or _now_iso()
        geo = _geofence(db, p.lat, p.lng, p.accuracy_m or 0, email=email)
        db.add(TrackPing(
            id=str(uuid.uuid4()), session_id=sess.id, employee_email=email,
            at=at, received_at=_now_iso(), local_date=_local_date(at, p.tz_offset_min or 0),
            lat=(p.lat or "").strip()[:24], lng=(p.lng or "").strip()[:24],
            accuracy_m=max(0, int(p.accuracy_m or 0)),
            battery_pct=int(p.battery_pct if p.battery_pct is not None else -1),
            permission=_ping_permission(getattr(p, "permission", "")),
            source="mobile", **geo))
        stored += 1
    db.commit()
    return {"stored": stored, "sessionId": sess.id, "intervalSec": _TRACK_INTERVAL_SEC}


def _track_stop_for(db: Session, email: str) -> dict:
    close_track_session(db, email, "manual")
    db.commit()
    return {"ok": True}


@router.post("/track/consent")
def track_consent(body: ConsentIn, request: Request,
                  dev: AgentDevice = Depends(get_agent_device), db: Session = Depends(get_db)):
    """Record or revoke standing tracking consent for the enrolled device's
    employee. Revoking also stops any running session immediately."""
    ip, ua = _client_meta(request)
    return _track_consent_for(db, dev.employee_email, body.granted, ip, ua)


@router.get("/track/config")
def track_config(dev: AgentDevice = Depends(get_agent_device), db: Session = Depends(get_db)):
    """What the device needs on launch: cadence, whether consent is on file, and
    whether the employee is clocked in right now (so the app knows to run)."""
    return _track_config_for(db, dev.employee_email)


@router.post("/track/start")
def track_start(dev: AgentDevice = Depends(get_agent_device), db: Session = Depends(get_db)):
    return _track_start_for(db, dev.employee_email, dev.id)


class PingItem(BaseModel):
    lat: str
    lng: str
    accuracy_m: Optional[int] = 0
    at: Optional[str] = ""          # device capture time (UTC ISO); server time if blank
    battery_pct: Optional[int] = -1
    tz_offset_min: Optional[int] = 0
    # The phone's location permission: always | when_in_use | '' (unknown -
    # the desktop/device agents and older apps send none).
    permission: Optional[str] = ""


_PING_PERMISSIONS = ("always", "when_in_use")


def _ping_permission(value) -> str:
    v = (value or "").strip().lower()
    return v if v in _PING_PERMISSIONS else ""


class PingBatch(BaseModel):
    pings: List[PingItem] = []


@router.post("/track/ping")
def track_ping(body: PingBatch, dev: AgentDevice = Depends(get_agent_device),
               db: Session = Depends(get_db)):
    """Batched location samples - the device's offline buffer flushes here, so a
    dead-zone stretch uploads on reconnect. Each ping keeps its DEVICE capture
    time, not receive time. Rejected unless clocked in AND consented."""
    return _track_ping_for(db, dev.employee_email, dev.id, body.pings)


@router.post("/track/stop")
def track_stop(dev: AgentDevice = Depends(get_agent_device), db: Session = Depends(get_db)):
    return _track_stop_for(db, dev.employee_email)


# ── The same, for the signed-in iPhone app (Sagar, 12/30/2026) ───────────────
# The native app signs in with the person's Microsoft login (get_current_user),
# not an enrolled device token, so these twins take the person from the
# login. Same rules as the device routes (docs/Field-Tracking-Spec.md): only
# while clocked in, only with recorded consent, 90-day retention, read by
# managers / HR in their scope. Sessions are marked TRACK_APP_DEVICE_ID.

def _track_email(user: dict) -> str:
    return (user.get("email") or "").strip().lower()


def _can_view_crew(user: dict, db: Session) -> bool:
    """Would /track/live let this person in? `require_tracking_read`'s check,
    asked without raising."""
    try:
        _tracking_viewer_grant(user=user, db=db)
    except HTTPException:
        return False
    return True


@router.get("/track/me/config")
def track_me_config(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """/track/config for the signed-in app, plus whether the person may open
    the live crew map (`canViewCrew`)."""
    return {**_track_config_for(db, _track_email(user)), "canViewCrew": _can_view_crew(user, db)}


@router.post("/track/me/consent")
def track_me_consent(body: ConsentIn, request: Request,
                     user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Record or revoke the signed-in person's tracking consent (revoking
    stops any running session), with the IP and app from the request."""
    ip, ua = _client_meta(request)
    return _track_consent_for(db, _track_email(user), body.granted, ip, ua)


@router.post("/track/me/start")
def track_me_start(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _track_start_for(db, _track_email(user), TRACK_APP_DEVICE_ID)


@router.post("/track/me/ping")
def track_me_ping(body: PingBatch, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The app's batched samples - /track/ping's rules exactly."""
    return _track_ping_for(db, _track_email(user), TRACK_APP_DEVICE_ID, body.pings)


@router.post("/track/me/stop")
def track_me_stop(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _track_stop_for(db, _track_email(user))


class TrackClockIn(BaseModel):
    kind: str                        # in | out
    lat: Optional[str] = ""
    lng: Optional[str] = ""
    accuracy_m: Optional[int] = 0
    tz_offset_min: Optional[int] = 0


@router.post("/track/clock")
def track_clock(body: TrackClockIn, request: Request, dev: AgentDevice = Depends(get_agent_device),
                db: Session = Depends(get_db)):
    """Clock in/out from the enrolled phone (token-authed, no Microsoft login -
    same self-punch model as the desktop agent's auto-clock). Punching in also
    opens a tracking session; punching out closes it. Feeds the SAME timesheets
    and approvals as web punches (source='mobile', adjustable)."""
    if body.kind not in ("in", "out"):
        raise HTTPException(400, "kind must be 'in' or 'out'")
    email = dev.employee_email
    last = (db.query(TimePunch)
            .filter(TimePunch.employee_email == email, TimePunch.voided == 0)
            .order_by(TimePunch.at.desc()).first())
    if body.kind not in _allowed_kinds(_effective_last_kind(last)):
        raise HTTPException(409, f"Can't clock '{body.kind}' right now.")
    now = _now_iso()
    geo = _geofence(db, body.lat, body.lng, body.accuracy_m or 0, email=email, ip=_client_meta(request)[0])
    _row = TimePunch(id=str(uuid.uuid4()), employee_email=email, kind=body.kind, at=now,
                     local_date=_local_date(now, body.tz_offset_min or 0),
                     tz_offset_min=body.tz_offset_min or 0,
                     lat=(body.lat or "").strip()[:24], lng=(body.lng or "").strip()[:24],
                     accuracy_m=max(0, int(body.accuracy_m or 0)),
                     # Phone punches carried no IP, so the hover showed none (Oct 18 2026).
                     ip=_client_meta(request)[0], user_agent=_client_meta(request)[1],
                     source="mobile", created_by=email, created_at=now, **geo)
    db.add(_row)
    _early_punch_alert(db, _row, email)
    if body.kind == "in":
        if _live_consent(db, email) is not None:
            _open_session(db, email) or _new_session(db, dev)  # start tracking on clock-in
    else:
        close_track_session(db, email, "clock_out")
    db.commit()
    if body.kind == "out":
        _stop_task_timer(db, email, now)
    return {"kind": body.kind, "clockedIn": body.kind == "in", "at": now,
            "geoStatus": geo["geo_status"], "trackable": _live_consent(db, email) is not None}


@router.get("/track/live")
def track_live(user: dict = Depends(require_tracking_read), db: Session = Depends(get_db)):
    """Latest ping per currently-tracked team member - the live crew map. Scoped
    to the viewer's team (whole company for HR/admins). Self-heals: a session
    whose last ping is older than the idle window is closed and dropped, so a
    phone that died (no clock-out) stops showing as live."""
    scope = _visible_emails(db, user)
    q = db.query(TrackSession).filter(TrackSession.ended_at == "")
    if scope is not None:
        q = q.filter(TrackSession.employee_email.in_(list(scope)))
    names = {(e.work_email or "").lower(): f"{e.first_name} {e.last_name}".strip()
             for e in db.query(NexusEmployee).all() if e.work_email}
    now = datetime.now(timezone.utc)
    crew, site_ids = [], set()
    for s in q.all():
        # Latest POSITION is the newest device-capture time; LIVENESS is the last
        # time we heard from the device (received_at). They differ when a device
        # flushes an offline buffer - old `at` values, fresh contact - so a worker
        # back from a dead zone must not be judged idle on a stale capture time.
        last = (db.query(TrackPing).filter(TrackPing.session_id == s.id)
                .order_by(TrackPing.at.desc()).first())
        contact = (db.query(TrackPing.received_at).filter(TrackPing.session_id == s.id)
                   .order_by(TrackPing.received_at.desc()).first())
        contact_t = _parse_iso(contact[0]) if contact and contact[0] else None
        if last is None or contact_t is None or (now - contact_t).total_seconds() > _TRACK_IDLE_STOP_SEC:
            s.ended_at = _now_iso()
            s.ended_reason = "idle"
            continue
        site_id = (last.work_site_id or "").strip()
        if site_id:
            site_ids.add(site_id)
        crew.append({
            "email": s.employee_email,
            "name": names.get(s.employee_email) or s.employee_email.split("@")[0].replace(".", " ").title(),
            "lat": last.lat, "lng": last.lng, "accuracyM": last.accuracy_m, "at": last.at,
            "geoStatus": last.geo_status, "workSiteName": last.work_site_name or "",
            "distanceM": last.distance_m or 0, "batteryPct": last.battery_pct,
            "sessionStart": s.started_at,
            # The latest ping's phone permission: when_in_use reads "Location
            # limited" on the map (pings stop once the app is in the background).
            "permission": last.permission or "",
            "_siteId": site_id,
        })
    db.commit()
    # The work site each row was judged against (the ping's work_site_id, the
    # same HrWorkSite _geofence matched), drawn at its real centre and fence
    # (Sagar, 12/30/2026: the app guessed it from the people's positions).
    # Read in one query for the whole crew; the radius is _judge's. Text like
    # lat/lng; '' / null when the site is gone or has no coordinates.
    fences = {}
    if site_ids:
        for st in db.query(HrWorkSite).filter(HrWorkSite.id.in_(list(site_ids))).all():
            if _has_fence(st):
                fences[st.id] = (str(st.latitude).strip(), str(st.longitude).strip(),
                                 max(25, int(st.radius_m or 150)))
    for c in crew:
        lat, lng, radius = fences.get(c.pop("_siteId"), ("", "", None))
        c.update({"workSiteLat": lat, "workSiteLng": lng, "workSiteRadiusM": radius})
    # Clocked in with no live session (Sagar, 12/30/2026): the map lists them
    # as "Location off" - no consent, tracking stopped, or a phone gone quiet
    # past the idle window above. Who they are and when they clocked in only;
    # never a position.
    tracked = {(c["email"] or "").lower() for c in crew}
    untracked = [{"email": em, "name": names.get(em) or em.split("@")[0].replace(".", " ").title(),
                  "clockedInAt": at}
                 for em, at in _clocked_in_since(db, scope).items() if em not in tracked]
    untracked.sort(key=lambda u: u["name"].lower())
    return {"crew": crew, "untracked": untracked}


def _clocked_in_since(db: Session, scope) -> dict:
    """{email: clock-in time} for everyone (in `scope`, None = all) clocked in
    RIGHT NOW - last punch a clock-in or a break, inside the 16-hour pairing
    guard (`_clocked_in_now`'s rule) - read in one query over the last two
    guard windows rather than once per person."""
    lo = (datetime.now(timezone.utc) - timedelta(minutes=2 * _MAX_SHIFT_MIN)).strftime("%Y-%m-%dT%H:%M:%S")
    q = db.query(TimePunch).filter(TimePunch.voided == 0, TimePunch.at >= lo)
    if scope is not None:
        q = q.filter(TimePunch.employee_email.in_(list(scope)))
    last, opened = {}, {}
    for p in q.order_by(TimePunch.at, TimePunch.created_at).all():
        em = (p.employee_email or "").lower()
        last[em] = p
        if p.kind == "in":
            opened[em] = p.at
    return {em: opened.get(em) or p.at for em, p in last.items()
            if p.kind != "out" and not _stale_open_shift(p)}


@router.get("/geofence-punches")
def geofence_punches(email: str = "", start: str = "", end: str = "",
                     user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Every located punch one person made in a date range, with the fence
    verdict, plus the company work sites and their fences - the "Geofence
    Punch" view (Charmi, Sep 25: SwipeClock's map of a person's punches, All /
    Out of Fence, with the site, coordinates and accuracy). Own punches for
    anyone; someone else's only inside the viewer's team scope."""
    target = (email or "").strip().lower() or user["email"].lower()
    if target != user["email"].lower():
        require_team_read(user=user, db=db)          # 403 unless a manager / HR viewer
        scope = _visible_emails(db, user)
        if scope is not None and target not in scope:
            raise HTTPException(403, "Not in your team")
    q = db.query(TimePunch).filter(TimePunch.employee_email == target, TimePunch.voided == 0)
    if start:
        q = q.filter(TimePunch.local_date >= start[:10])
    if end:
        q = q.filter(TimePunch.local_date <= end[:10])
    punches = q.order_by(TimePunch.at.asc()).all()
    emp = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == target).first()
    # The sites this person may punch at are marked `assigned` (several now,
    # Sep 29); the rest of their company's sites still draw on the map.
    allowed = set(_allowed_site_ids(emp)) if emp else set()
    assigned = next(iter(allowed)) if len(allowed) == 1 else ""
    sites = []
    pool = list(company_sites(db, (emp.company or "") if emp else ""))
    missing = [i for i in allowed if all(st.id != i for st in pool)]
    if missing:
        pool += db.query(HrWorkSite).filter(HrWorkSite.id.in_(missing)).all()
    live = _live_geo(db, target, punches)
    for st in pool:
        try:
            lat, lng = float(st.latitude), float(st.longitude)
        except (TypeError, ValueError):
            continue
        sites.append({"id": st.id, "name": st.name or "", "lat": lat, "lng": lng, "radiusM": max(25, int(st.radius_m or 150)),
                      "address": st.address or "", "assigned": st.id in allowed})
    rows = []
    for p in punches:
        if p.kind not in ("in", "out"):
            continue
        g = live.get(p.id) or {"geo_status": p.geo_status or "no_location", "work_site_id": p.work_site_id or "",
                               "work_site_name": p.work_site_name or "", "distance_m": p.distance_m or 0}
        rows.append({
            "id": p.id, "at": p.at, "localDate": p.local_date, "tzOffsetMin": p.tz_offset_min or 0,
            "kind": p.kind, "lat": (p.lat or ""), "lng": (p.lng or ""), "accuracyM": int(p.accuracy_m or 0),
            "geoStatus": g["geo_status"], "workSiteId": g.get("work_site_id") or "",
            "workSiteName": g.get("work_site_name") or "", "distanceM": int(g.get("distance_m") or 0),
            "source": p.source or "", "note": p.note or "",
        })
    name = f"{emp.first_name} {emp.last_name}".strip() if emp else target
    return {"email": target, "name": name, "remote": bool(emp and (emp.work_remote or 0)),
            "hybrid": bool(emp and int(emp.work_remote or 0) == 2), "assignedSiteId": assigned,
            "allowedSiteIds": sorted(allowed),
            "start": start, "end": end, "sites": sites, "punches": rows,
            "outOfFence": sum(1 for r in rows if r["geoStatus"] == "out_of_fence")}


def _live_points(db: Session, emails=None) -> dict:
    """email -> the newest ping of each person's OPEN live-location session
    (iPhone app or enrolled device), skipping sessions gone quiet past the
    idle window (/track/live closes those). One grouped query for everyone,
    so the Locations map doesn't run a query per person."""
    from sqlalchemy import func
    q = (db.query(TrackPing.session_id, func.max(TrackPing.at), func.max(TrackPing.received_at))
         .join(TrackSession, TrackSession.id == TrackPing.session_id)
         .filter(TrackSession.ended_at == ""))
    if emails is not None:
        q = q.filter(TrackSession.employee_email.in_(list(emails)))
    now = datetime.now(timezone.utc)
    newest = {}
    for sid, at, received in q.group_by(TrackPing.session_id).all():
        contact = _parse_iso(received or "")
        if contact is None or (now - contact).total_seconds() > _TRACK_IDLE_STOP_SEC:
            continue
        ping = (db.query(TrackPing).filter(TrackPing.session_id == sid, TrackPing.at == at).first())
        if ping is None:
            continue
        email = (ping.employee_email or "").lower()
        if email not in newest or (ping.at or "") > (newest[email].at or ""):
            newest[email] = ping
    return newest


@router.get("/locations")
def team_locations(user: dict = Depends(require_tracking_read), db: Session = Depends(get_db)):
    """Each employee's LATEST punch location, for the Locations map. Scoped to the
    viewer's team (whole company for HR/admins). A punch carries lat/lng even when
    the geofence can't judge it (no site, or a coarse desktop fix), so this shows
    where each person last punched from. Joined with company/department/country +
    photo so the map can filter and pin with the person's avatar."""
    from models import HrEntity
    scope = _visible_emails(db, user)
    ents = {e.id: e for e in db.query(HrEntity).all()}
    people = []
    # Keyed off the people who PUNCH, not the HR status (Neil, 10/08: an
    # external staffer - a guest identity still "onboarding" in People - had
    # clocked in and was nowhere on the map). Anyone with a located punch in
    # the viewer's scope is shown unless they have left (offboarded /
    # inactive); a punching person with no People row at all still appears,
    # named by their email.
    by_email = {(e.work_email or "").lower(): e for e in db.query(NexusEmployee).all() if e.work_email}
    punchers = [r[0] for r in db.query(TimePunch.employee_email)
                .filter(TimePunch.voided == 0, TimePunch.lat.isnot(None), TimePunch.lat != "")
                .distinct().all()]
    # Live location (Sagar, 12/30/2026): while someone is clocked in and their
    # iPhone is sharing, the newest live point beats the punch spot - a punch
    # from a desktop with location off otherwise left them on an old pin
    # reading "Last known location". Sharing people with no located punch at
    # all are listed too.
    live = _live_points(db, scope)
    for email in sorted({(e or "").lower() for e in punchers if e} | set(live)):
        if scope is not None and email not in scope:
            continue
        em = by_email.get(email)
        if em is not None and (em.status or "active") in ("offboarded", "inactive"):
            continue
        if em is None:
            em = SimpleNamespace(first_name="", last_name="", photo_url="", job_title="", department="", company="")
        # Latest punch WITH coordinates (for the pin), and latest punch OVERALL
        # (for the clocked-in dot). Usually the same row, but a manual +add punch
        # has no coords, so keep them separate.
        loc = (db.query(TimePunch)
               .filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                       TimePunch.lat.isnot(None), TimePunch.lat != "")
               .order_by(TimePunch.at.desc()).first())
        last = (db.query(TimePunch).filter(TimePunch.employee_email == email, TimePunch.voided == 0)
                .order_by(TimePunch.at.desc()).first())
        last_kind = last.kind if last else ""
        # working (clocked in) / on_break / off (clocked out or never in today)
        status = ("on_break" if last_kind == "break_start"
                  else "working" if last_kind in ("in", "break_end")
                  else "off")
        ping = live.get(email) if status != "off" else None
        if ping is not None and loc is not None and (_parse_iso(ping.at) or datetime.min.replace(tzinfo=timezone.utc)) \
                <= (_parse_iso(loc.at) or datetime.min.replace(tzinfo=timezone.utc)):
            ping = None   # a fresher located punch wins
        if not loc and ping is None:
            continue
        ent = ents.get(em.company or "")
        if ping is not None:
            # A live point: judged against the work sites when it arrived.
            device = "mobile"
            g = {"geo_status": ping.geo_status or "no_location", "work_site_name": ping.work_site_name or ""}
            spot = SimpleNamespace(lat=ping.lat, lng=ping.lng, accuracy_m=ping.accuracy_m, at=ping.at)
        else:
            # Device the LOCATION punch came from - a phone gives real GPS, a desktop
            # only a coarse Wi-Fi/IP fix, so this explains the accuracy at a glance.
            ua = (loc.user_agent or "").lower()
            device = "mobile" if any(k in ua for k in ("mobi", "android", "iphone", "ipad", "ipod")) else "desktop"
            # Judged now against today's allowed sites, like the timecard (Sep 29).
            g = _live_geo(db, email, [loc]).get(loc.id) or {"geo_status": loc.geo_status or "no_location",
                                                              "work_site_name": loc.work_site_name or ""}
            spot = loc
        people.append({
            "email": email,
            "name": f"{em.first_name} {em.last_name}".strip() or email,
            "photoUrl": em.photo_url or "",
            "jobTitle": em.job_title or "",
            "department": em.department or "",
            "companyId": em.company or "",
            "companyName": (ent.name if ent else ""),
            "country": (ent.country if ent else ""),
            "lat": spot.lat, "lng": spot.lng, "accuracyM": spot.accuracy_m or 0,
            "geoStatus": g["geo_status"],
            "workSiteName": g.get("work_site_name") or "",
            "at": spot.at,
            "clockedIn": status != "off",
            "status": status,
            "device": device,
            # The location is STALE when the current (latest) punch carried no
            # coordinates - e.g. clocked in from a desktop that didn't share
            # location - so this pin is a last-known spot, not where they are now.
            # A live phone point is never stale.
            "locStale": ping is None and bool(last and loc.id != last.id),
            # True when the pin is the phone's live location, not a punch.
            "live": ping is not None,
            "permission": (ping.permission or "") if ping is not None else "",
            "statusAt": last.at if last else spot.at,
        })
    return {"people": people}


@router.get("/track/path")
def track_path(email: str, date: str, user: dict = Depends(require_tracking_read),
               db: Session = Depends(get_db)):
    """Ordered breadcrumb for one employee on one local date - the map replay."""
    em = email.strip().lower()
    scope = _visible_emails(db, user)
    if scope is not None and em not in scope:
        raise HTTPException(403, "Outside your team")
    pings = (db.query(TrackPing)
             .filter(TrackPing.employee_email == em, TrackPing.local_date == date)
             .order_by(TrackPing.at).all())
    return {"email": em, "date": date, "points": [{
        "at": p.at, "lat": p.lat, "lng": p.lng, "accuracyM": p.accuracy_m,
        "geoStatus": p.geo_status, "workSiteName": p.work_site_name or "",
        "distanceM": p.distance_m or 0, "batteryPct": p.battery_pct,
    } for p in pings]}


def purge_old_track_pings(db: Session, days: int = _TRACK_RETENTION_DAYS) -> int:
    """Retention guardrail: delete raw pings older than the window, plus sessions
    that ended before it. Called from the daily reminders job. Returns rows cut."""
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%d")
    n = (db.query(TrackPing).filter(TrackPing.local_date < cutoff)
         .delete(synchronize_session=False))
    db.query(TrackSession).filter(TrackSession.ended_at != "",
                                  TrackSession.ended_at < cutoff).delete(synchronize_session=False)
    db.commit()
    return n


# ── Shifts, groups, and bulk assignment ──────────────────────────────────────

class ShiftIn(BaseModel):
    name: str
    code: Optional[str] = ""
    start_hhmm: str = "09:00"
    end_hhmm: str = "17:00"
    days: str = "1,2,3,4,5"
    grace_min: int = 10
    color: Optional[str] = "#2563eb"
    timezone: Optional[str] = "America/Los_Angeles"
    break_min: int = 0                 # unpaid break inside the shift, minutes
    # The HrEntity company this shift type belongs to ('' = shared with every
    # company). None = leave as is on an edit; on create, a company-limited
    # caller's own company, '' for company-wide access (Shifts Phase 0).
    company_id: Optional[str] = None
    # The teams this type is for (11/04/2026); [] = every team. None = leave
    # as is on an edit.
    group_ids: Optional[List[str]] = None


def _shift_group_ids(s) -> list:
    """A shift type's teams (Shift.group_ids); [] = every team."""
    try:
        v = json.loads(getattr(s, "group_ids", "") or "[]")
    except (TypeError, ValueError):
        return []
    return [str(x) for x in v if str(x).strip()] if isinstance(v, list) else []


def _clean_shift_groups(db: Session, ids) -> str:
    """The stored form of a picked team list: known team ids only, in order."""
    known = {g.id for g in db.query(ShiftGroup.id).all()}
    out = []
    for gid in ids or []:
        gid = str(gid or "").strip()
        if gid and gid not in out:
            if gid not in known:
                raise HTTPException(400, "Team not found.")
            out.append(gid)
    return json.dumps(out) if out else ""


_BREAK_MAX_MIN = 480


_HHMM_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
_LOOSE_HHMM_RE = re.compile(r"^\s*(\d{1,2}):(\d{2})\s*([AaPp][Mm])?\s*$")
HHMM_HINT = "Use HH:MM, e.g. 09:00"


def _check_hhmm(*values) -> None:
    """Every start / end on every write is HH:MM, zero-padded (Oct 2, Shifts
    QA B2-6): an unpadded "9:00" sorted after "17:00", broke the overnight
    test (end < start) and _interval."""
    for v in values:
        if not _HHMM_RE.match(str(v or "")):
            raise HTTPException(400, HHMM_HINT)


def _pad_hhmm(v) -> str:
    """'9:00' -> '09:00', '5:30 PM' -> '17:30' (the spreadsheet import); an
    unreadable value comes back unchanged for _check_hhmm to refuse."""
    m = _LOOSE_HHMM_RE.match(str(v or ""))
    if not m:
        return str(v or "").strip()
    h, mi, ap = int(m.group(1)), m.group(2), (m.group(3) or "").upper()
    if ap == "PM" and h < 12:
        h += 12
    elif ap == "AM" and h == 12:
        h = 0
    return f"{h:02d}:{mi}"


def _shift_minutes(start: str, end: str) -> int:
    """Length of a shift in minutes; an end at or before the start runs
    into the next day."""
    try:
        s = int(start[:2]) * 60 + int(start[3:5])
        e = int(end[:2]) * 60 + int(end[3:5])
    except (TypeError, ValueError, IndexError):
        return 0
    if e == s:
        return 0
    return e - s if e > s else e + 24 * 60 - s


def _check_span(start: str, end: str) -> None:
    """Start and end at the same minute is not a 24-hour shift - it is a typo,
    and the grid used to count it as a full day (QA D3). An end BEFORE the
    start is still fine: that is an overnight shift."""
    if (start or "")[:5] and (start or "")[:5] == (end or "")[:5]:
        raise HTTPException(400, "Start and end can't be the same time.")


def _is_active_emp(e) -> bool:
    """On the schedule = status active and not in the recycle bin (Oct 2,
    Shifts QA B2-10: 13 of 69 grid rows on PROD were inactive or deleted)."""
    return e is not None and (e.status or "active").lower() == "active" and not (e.deleted_at or "")


def _active_people(db: Session) -> dict:
    """{email: NexusEmployee} for everyone who can be scheduled - active AND
    switched On the Schedule (shift_roster.on_schedule, Neil 11/03/2026)."""
    import shift_roster
    return {(e.work_email or "").lower(): e for e in db.query(NexusEmployee).all()
            if shift_roster.on_schedule(e)}


def _plain_active_people(db: Session) -> dict:
    """{email: NexusEmployee} for everyone ACTIVE in People, on the schedule
    or not - schedulers and weather deciders (an off-schedule manager still
    runs schedules)."""
    return {(e.work_email or "").lower(): e for e in db.query(NexusEmployee).all()
            if e.work_email and _is_active_emp(e)}


def _check_people(db: Session, emails, what: str = "", roster: bool = True) -> set:
    """400 unless every email is an ACTIVE person in People - and, with
    `roster`, On the Schedule. Returns the set."""
    out = {str(e or "").strip().lower() for e in emails if str(e or "").strip()}
    if not out:
        return out
    active = _plain_active_people(db)
    bad = sorted(e for e in out if e not in active)
    if bad:
        raise HTTPException(400, f"Not in the People list{what}: {', '.join(bad)}")
    if roster:
        import shift_roster
        off = sorted(e for e in out if not shift_roster.is_switched_on(active[e]))
        if off:
            raise HTTPException(400, f"Off the schedule{what}: {', '.join(off)}. Put them back on the schedule first.")
    return out


def _clamp_break(v) -> int:
    try:
        return max(0, min(_BREAK_MAX_MIN, int(v or 0)))
    except (TypeError, ValueError):
        return 0


def _valid_tz(tz: str) -> str:
    tz = (tz or "").strip()
    try:
        ZoneInfo(tz)
        return tz
    except (ZoneInfoNotFoundError, ValueError):
        return "America/Los_Angeles"


def _shift_dict(s: Shift) -> dict:
    return {"id": s.id, "name": s.name, "code": s.code or "", "start": s.start_hhmm,
            "end": s.end_hhmm, "days": s.days, "graceMin": s.grace_min, "color": s.color,
            "timezone": s.timezone or "America/Los_Angeles", "breakMin": int(getattr(s, "break_min", 0) or 0),
            "companyId": getattr(s, "company_id", "") or "", "groupIds": _shift_group_ids(s)}


@router.get("/shifts")
def list_shifts(company: str = "", user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    """Shift types: the shared ones ('' company) plus those of the companies
    the caller may see (Shifts Phase 0). `?company=<id>` narrows to that
    company's own types plus the shared ones."""
    # How much hangs off each preset - what the delete confirmation tells the
    # manager before they remove one.
    placed = dict(db.query(ScheduledShift.shift_id, func.count(ScheduledShift.id))
                  .filter(ScheduledShift.shift_id != "").group_by(ScheduledShift.shift_id).all())
    assigned = dict(db.query(ShiftAssignment.shift_id, func.count(ShiftAssignment.id))
                    .filter(ShiftAssignment.shift_id != "").group_by(ShiftAssignment.shift_id).all())
    admit = _visible_companies(db, user)
    company = (company or "").strip()
    if company and admit is not None and company not in admit:
        raise HTTPException(403, "That company is outside your access.")
    companies, can_pick = _company_choices(db, user, admit)
    from routers.shift_requests import get_settings as _sr_settings
    rows = [s for s in db.query(Shift).order_by(Shift.name).all()
            if _company_admitted(getattr(s, "company_id", "") or "", admit)
            and (not company or (getattr(s, "company_id", "") or "") in ("", company))]
    manage = _manage_companies(db, user)
    return {"shifts": [{**_shift_dict(s), "placed": int(placed.get(s.id, 0)), "assigned": int(assigned.get(s.id, 0))}
                       for s in rows],
            "defaultTimezone": _sr_settings(db, company).get("timeZone") or "America/Los_Angeles",
            "companies": companies, "canPickCompany": can_pick,
            # Whether this caller may add / edit / delete shift types at all
            # (company-wide, or for at least one company) - a plain manager
            # cannot since Phase 0, and the screen hides the controls.
            "canManage": can_manage_shifts(user) and (manage is None or bool(manage))}


@router.post("/shifts")
def create_shift(body: ShiftIn, user: dict = Depends(require_shift_manage), db: Session = Depends(get_db)):
    if not body.name.strip():
        raise HTTPException(400, "Name is required")
    _check_hhmm(body.start_hhmm, body.end_hhmm)
    _check_span(body.start_hhmm, body.end_hhmm)
    company_id = _company_for_new(db, user, body.company_id)
    _require_company_manage(user, db, company_id, "Adding a shift type")
    s = Shift(id=str(uuid.uuid4()), name=body.name.strip()[:80], code=(body.code or "").strip()[:12],
              start_hhmm=body.start_hhmm[:5], end_hhmm=body.end_hhmm[:5],
              days=body.days[:40], grace_min=max(0, int(body.grace_min or 0)),
              color=(body.color or "#2563eb")[:9], timezone=_valid_tz(body.timezone),
              break_min=_clamp_break(body.break_min), company_id=company_id,
              group_ids=_clean_shift_groups(db, body.group_ids),
              created_by=user["email"], created_at=_now_iso())
    db.add(s)
    db.commit()
    return _shift_dict(s)


@router.patch("/shifts/{shift_id}")
def update_shift(shift_id: str, body: ShiftIn, user: dict = Depends(require_shift_manage), db: Session = Depends(get_db)):
    s = db.query(Shift).filter(Shift.id == shift_id).first()
    if not s:
        raise HTTPException(404, "Shift not found")
    _require_company_manage(user, db, getattr(s, "company_id", "") or "", "Editing this shift type", preset_id=s.id)
    if body.company_id is not None and (body.company_id or "").strip() != (getattr(s, "company_id", "") or ""):
        new_company = _company_for_new(db, user, body.company_id)
        _require_company_manage(user, db, new_company, "Moving a shift type to that company")
        s.company_id = new_company
    _check_hhmm(body.start_hhmm, body.end_hhmm)
    _check_span(body.start_hhmm, body.end_hhmm)
    old = ((s.start_hhmm or "")[:5], (s.end_hhmm or "")[:5], (s.timezone or "").strip() or _team_tz(db))
    s.name = body.name.strip()[:80]
    s.code = (body.code or "").strip()[:12]
    s.start_hhmm = body.start_hhmm[:5]
    s.end_hhmm = body.end_hhmm[:5]
    s.days = body.days[:40]
    s.grace_min = max(0, int(body.grace_min or 0))
    s.color = (body.color or "#2563eb")[:9]
    s.timezone = _valid_tz(body.timezone)
    moved = _carry_type_to_placements(db, s, old, user["email"])
    s.break_min = _clamp_break(body.break_min)   # new placements only; placed shifts keep theirs
    if body.group_ids is not None:
        s.group_ids = _clean_shift_groups(db, body.group_ids)
    db.commit()
    return {**_shift_dict(s), "placementsUpdated": moved}


def _carry_type_to_placements(db: Session, s: Shift, old: tuple, actor: str) -> int:
    """A shift type's new times / zone carry to its placements from today (the
    type's own day) on (Pranshu, 11/21/2026: "it should change the same in shifts
    of that day and the future dates"; the zone alone since 11/12/2026). A
    placement follows a field only while it still has the type's OLD value - a
    time or zone picked by hand for one day stays, past days keep theirs, a
    weather call's times stay. Each moved shift is logged and its Outlook event
    follows. Returns how many moved."""
    import shift_expect
    old_start, old_end, old_tz = old
    times_moved = (old_start, old_end) != (s.start_hhmm, s.end_hhmm)
    if not times_moved and old_tz == s.timezone:
        return 0
    today = datetime.now(timezone.utc).astimezone(shift_expect.zone(s.timezone)).date().isoformat()
    moved = []
    for r in (db.query(ScheduledShift)
              .filter(ScheduledShift.shift_id == s.id, ScheduledShift.work_date >= today).all()):
        if r.pending_delete or (r.weather_status or ""):
            continue
        before = shift_log.snapshot(r)
        if old_tz != s.timezone and (r.timezone or "").strip() == old_tz:
            r.timezone = s.timezone
        if times_moved and (r.start_hhmm, r.end_hhmm) == (old_start, old_end):
            r.start_hhmm, r.end_hhmm = s.start_hhmm, s.end_hhmm
        after = shift_log.snapshot(r)
        if after != before:
            shift_log.record(db, "edited", r, actor, before=before, after=after,
                             reason=f"Shift type {s.name} changed in Settings")
            moved.append(r)
    published = [r.id for r in moved if r.published and r.employee_email]
    if published:
        import shift_calendar
        shift_calendar.enqueue(db, published)
    return len(moved)


@router.delete("/shifts/{shift_id}")
def delete_shift(shift_id: str, user: dict = Depends(require_shift_manage), db: Session = Depends(get_db)):
    s = db.query(Shift).filter(Shift.id == shift_id).first()
    kept = 0
    if s:
        _require_company_manage(user, db, getattr(s, "company_id", "") or "", "Deleting this shift type", preset_id=s.id)
        # Shifts already placed from this preset stay on the schedule. They
        # took their code and color from the preset, so hand both to each
        # shift before it goes - otherwise they turn into gray, unnamed
        # "Shift" chips the moment the preset is deleted.
        for r in db.query(ScheduledShift).filter(ScheduledShift.shift_id == shift_id).all():
            if not (r.color or "").strip():
                r.color = s.color or ""
            if not (r.label or "").strip():
                r.label = (s.code or s.name or "")[:80]
            kept += 1
        db.delete(s)
    db.query(ShiftAssignment).filter(ShiftAssignment.shift_id == shift_id).delete()
    db.commit()
    return {"ok": True, "placedKept": kept}


def _require_unscoped_team(user: dict, db: Session, what: str = "Managing shift groups") -> None:
    """Shift groups + their Teams-chat bindings are a cross-company scheduling
    construct (a group can hold people from several companies, and its chat
    routes their BOD/EOD). A company-scoped People admin must not remap them or
    reroute another company's work-log delivery - that stays whole-team."""
    if _visible_emails(db, user) is not None:
        raise HTTPException(403, f"{what} needs company-wide team access")


# ── Company dimension (Shifts Phase 0, Neil, Oct 14 2026) ────────────────────
# Shift types and groups carry an HrEntity company_id; '' = shared with every
# company. Before this, any level-3 manager could edit or delete a shift type
# that every company's shifts point at.

def _manage_companies(db: Session, user: dict):
    """The companies whose shift types, groups and settings this caller may
    change. None = company-wide. Otherwise: their tenant scope when the
    multi-company walls are on, else the company set their People grant is
    limited to (a manager's own-team limit is NOT one - Neil, Oct 12), else
    nothing."""
    from auth import company_scope, hr_scope, is_team_scope
    scope = company_scope(user, db)
    if scope is not None:
        return set(scope)
    if _visible_emails(db, user) is None:
        return None
    hs = hr_scope(user, db)
    if hs is not None and not is_team_scope(hs):
        return set(hs)
    return set()


def _require_company_manage(user: dict, db: Session, company_id: str, what: str,
                            preset_id: str = "", group_id: str = "") -> None:
    """403 unless the caller may change something that belongs to
    `company_id`. A company's own record passes for a caller whose access is
    limited to that company. A SHARED record (company_id '') needs
    company-wide access - except an EXISTING shared preset (`preset_id`) or
    group (`group_id`), which a company-limited caller may change when
    everyone on it is in their companies, or nobody is on it at all:
    ownership by use (the migration left every preset shared, and a company
    administrator could no longer touch any of them). Creating a new shared
    record and the tenant settings stay company-wide only."""
    allowed = _manage_companies(db, user)
    if allowed is None:
        return
    if company_id and company_id in allowed:
        return
    if not company_id and allowed and (preset_id or group_id) \
            and _shared_used_within(db, allowed, preset_id=preset_id, group_id=group_id):
        return
    raise HTTPException(403, f"{what} needs company-wide access")


def _shared_used_within(db: Session, companies: set, preset_id: str = "", group_id: str = "") -> bool:
    """Whether every person a shared preset / group is in use for - assigned
    it as usual hours, placed on it, or a member of the group - belongs to
    one of `companies`. True when nobody is on it."""
    emails: set = set()
    if preset_id:
        emails |= {(e or "").lower() for (e,) in db.query(ShiftAssignment.employee_email)
                   .filter(ShiftAssignment.shift_id == preset_id).all() if e}
        emails |= {(e or "").lower() for (e,) in db.query(ScheduledShift.employee_email)
                   .filter(ScheduledShift.shift_id == preset_id, ScheduledShift.employee_email != "").all() if e}
    if group_id:
        emails |= {(e or "").lower() for (e,) in db.query(ShiftGroupMember.employee_email)
                   .filter(ShiftGroupMember.group_id == group_id).all() if e}
        emails |= {(e or "").lower() for (e,) in db.query(ScheduledShift.employee_email)
                   .filter(ScheduledShift.group_id == group_id, ScheduledShift.employee_email != "").all() if e}
    if not emails:
        return True
    theirs = {(em or "").lower(): (c or "").strip() for em, c in
              db.query(NexusEmployee.work_email, NexusEmployee.company)
              .filter(func.lower(NexusEmployee.work_email).in_(sorted(emails))).all()}
    return all(theirs.get(em, "") in companies for em in emails)


def _visible_companies(db: Session, user: dict):
    """The companies whose shift types this caller sees (shared ones always
    show). None = every company. Otherwise their tenant scope (walls on),
    the company set of their People grant, or the companies of the people
    they can see - a manager sees the types their own team could be on."""
    from auth import company_scope, hr_scope, is_team_scope, _module_level
    scope = company_scope(user, db)
    if scope is not None:
        return set(scope)
    visible = _visible_emails(db, user)
    if visible is None:
        return None
    if _module_level(user["email"], "hr", db) >= 1:
        hs = hr_scope(user, db)
        if hs is not None and not is_team_scope(hs):
            return set(hs)
    emails = [e for e in visible if e]
    if not emails:
        return set()
    return {(c or "").strip() for (c,) in db.query(NexusEmployee.company)
            .filter(func.lower(NexusEmployee.work_email).in_(emails)).all() if (c or "").strip()}


def _company_admitted(company_id: str, admit) -> bool:
    return not company_id or admit is None or company_id in admit


def _company_choices(db: Session, user: dict, admit=...) -> tuple:
    """([{id, name}] the caller may pick a company from, more than one?)."""
    from models import HrEntity
    if admit is ...:
        admit = _visible_companies(db, user)
    rows = db.query(HrEntity).order_by(HrEntity.name).all()
    companies = [{"id": e.id, "name": e.name or ""} for e in rows if admit is None or e.id in admit]
    return companies, len(companies) > 1


def _company_for_new(db: Session, user: dict, requested) -> str:
    """The company a new shift type or group lands on: the one asked for,
    else the caller's own company when their access is company-limited,
    else '' (shared). A company-limited caller sending None OR '' gets their
    own company (an older client always sends '' - it must not mean "shared",
    which they may not create). A named company must exist."""
    from auth import company_of
    from models import HrEntity
    cid = (requested or "").strip() if requested is not None else ""
    if not cid and _manage_companies(db, user) is not None:
        cid = company_of(user, db) or ""
    if cid and not db.query(HrEntity.id).filter(HrEntity.id == cid).first():
        raise HTTPException(400, "Company not found.")
    return cid


def _ordered_groups(db: Session) -> list:
    """Teams in the managers' own order (Reorder Teams), then by name."""
    return sorted(_groups_by_name(db), key=lambda g: (int(getattr(g, "sort_order", 0) or 0), (g.name or "").lower()))


def _group_editable(db: Session, user: dict, g) -> bool:
    """May this caller change a team's name, members or archive state (Neil,
    Sep 30: "Add members", the team's ... menu)? A manager with company-wide
    team access, or a manager named as that team's scheduler. A Shift
    Planner grant (Full or Owner) counts only on the teams it is named
    Scheduler on."""
    if _grant_only(user):
        return _shift_rank(user) >= GRANT_FULL and (user.get("email") or "").lower() in _schedulers(g)
    if not can_manage_shifts(user):
        return False
    plain = {k: v for k, v in user.items() if k not in ("_sched_extra", "_group_scheduler")}
    return _visible_emails(db, plain) is None or (user.get("email") or "").lower() in _schedulers(g)


# Weather Call (Neil, Oct 10 2026): the weather call is made by the company
# manager or a designee in charge of the group, and a designee must be able
# to change shifts - so every decider needs Manage access to Shifts.
WEATHER_DECIDER_DENIED = ("{who} cannot make the weather call - weather deciders need Manage access "
                          "to Shifts (manager and above).")


def _clean_deciders(db: Session, emails: list, existing: list = ()) -> str:
    """Only the deciders being ADDED are checked (Neil, Oct 12): one who has
    since left People or lost Manage access stays on the list - so any other
    edit to the group still saves - and the weather routing skips them
    (weather_watch.deciders_for / weather_call.may_decide)."""
    out = list(dict.fromkeys(e.strip().lower() for e in emails if e and e.strip()))
    kept = set(existing or ())
    added = [em for em in out if em not in kept]
    _check_people(db, added, " (weather deciders)", roster=False)
    from auth import level_in_module
    for em in added:   # a Shift Planner Owner counts as a manager here
        if level_in_module(em, SHIFT_GRANT, SHIFT_MANAGE_LEVEL, db) < SHIFT_MANAGE_LEVEL:
            raise HTTPException(400, WEATHER_DECIDER_DENIED.format(who=em))
    return json.dumps(out)


def _apply_weather(db: Session, g, body: "GroupIn") -> None:
    """The group's work site, weather deciders and alerts switch - each
    None = leave as is."""
    if body.work_site_id is not None:
        sid = (body.work_site_id or "").strip()
        if sid and not db.query(HrWorkSite.id).filter(HrWorkSite.id == sid).first():
            raise HTTPException(400, "Work site not found.")
        g.work_site_id = sid
    if body.weather_deciders is not None:
        g.weather_decider_emails = _clean_deciders(db, body.weather_deciders, _weather_deciders(g))
    if body.weather_alerts is not None:
        g.weather_alerts = 1 if body.weather_alerts else 0


def _site_map(db: Session) -> dict:
    return {s.id: s for s in db.query(HrWorkSite).all()}


def _group_weather(g, sites: dict) -> dict:
    """The weather fields of a group row: its site (and whether that site
    has coordinates the forecast can use), its deciders, its switch."""
    site = sites.get(getattr(g, "work_site_id", "") or "")
    alerts = getattr(g, "weather_alerts", 1)
    return {"workSiteId": getattr(g, "work_site_id", "") or "",
            "workSiteName": (site.name or "") if site else "",
            "siteLocated": bool(site and (site.latitude or "").strip() and (site.longitude or "").strip()),
            "weatherDeciders": _weather_deciders(g),
            "weatherAlerts": bool(int(alerts if alerts is not None else 1))}


@router.get("/shift-groups")
def list_shift_groups(user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    scope = _visible_emails(db, user)
    members = {}
    for m in db.query(ShiftGroupMember).all():
        if scope is None or (m.employee_email or "").lower() in scope:
            members.setdefault(m.group_id, []).append(m.employee_email)
    sites = _site_map(db)
    # Cut to the shared groups and the caller's companies, like the shift
    # types (Phase 0): a company-limited caller never sees another
    # company's team by name (QA, Oct 15).
    admit = _visible_companies(db, user)
    companies, can_pick = _company_choices(db, user, admit)
    auto = {}
    for m in db.query(ShiftGroupMember).filter(ShiftGroupMember.source == _sgd.AUTO).all():
        auto.setdefault(m.group_id, []).append(m.employee_email)
    return {"groups": [{"id": g.id, "name": g.name, "members": members.get(g.id, []),
                        # Members the group's department put there (Oct 28) - the editor
                        # shows them as from the department, not removable by hand.
                        "autoMembers": [e for e in auto.get(g.id, []) if e in members.get(g.id, [])], **_group_flags(g),
                        "schedulers": _schedulers(g), "archived": bool(getattr(g, "archived", 0)),
                        "sortOrder": int(getattr(g, "sort_order", 0) or 0),
                        "chatId": g.teams_chat_id or "", "chatName": g.teams_chat_name or "",
                        # chat | channel; for a channel, chatId/chatName are the CHANNEL.
                        "teamsTarget": _target_of(g), "teamId": g.teams_team_id or "",
                        "teamName": g.teams_team_name or "",
                        # '' = shared across companies (Shifts Phase 0).
                        "companyId": getattr(g, "company_id", "") or "", **_group_weather(g, sites)}
                       for g in _ordered_groups(db) if _company_admitted(getattr(g, "company_id", "") or "", admit)],
            # Shared groups are changed company-wide only (_require_company_manage),
            # so the screen offers New / Edit / Delete to those who can use them.
            "canManageGroups": scope is None and can_manage_shifts(user),
            "companies": companies, "canPickCompany": can_pick}


class GroupIn(BaseModel):
    name: str
    members: List[str] = []
    teams_chat_id: Optional[str] = None
    teams_chat_name: Optional[str] = None
    # Channel binding (Oct 6): teams_target "channel" + the channel's team.
    # teams_chat_id/_name then carry the channel. None = leave as is.
    teams_target: Optional[str] = None
    teams_team_id: Optional[str] = None
    teams_team_name: Optional[str] = None
    schedulers: Optional[List[str]] = None   # None = leave as is
    sort_order: Optional[int] = None         # None = leave as is
    # Weather Call (Oct 2026). None = leave as is; work_site_id '' clears the site.
    work_site_id: Optional[str] = None
    weather_deciders: Optional[List[str]] = None
    weather_alerts: Optional[bool] = None
    # The HrEntity company this group belongs to ('' = shared). None = leave
    # as is; on create, a company-limited caller's own company (Phase 0).
    company_id: Optional[str] = None
    # Neil, Oct 28 2026. None = leave as is. open_shifts: this team may post
    # open shifts (off by default); department: the department it follows.
    open_shifts: Optional[bool] = None
    department: Optional[str] = None


def _target_of(g) -> str:
    return "channel" if (getattr(g, "teams_target", "") or "") == "channel" else "chat"


def _group_flags(g) -> dict:
    return {"openShifts": bool(int(getattr(g, "open_shifts", 0) or 0)), "department": getattr(g, "department", "") or ""}


def _apply_group_flags(g, body: "GroupIn") -> None:
    if body.open_shifts is not None:
        g.open_shifts = 1 if body.open_shifts else 0
    if body.department is not None:
        g.department = (body.department or "").strip()[:120]


OPEN_SHIFTS_OFF = "Open shifts are off for {team}. Turn them on for the team in Settings > Shifts & Scheduling > Groups."


def _open_shifts_on(g) -> bool:
    return bool(int(getattr(g, "open_shifts", 0) or 0))


def _require_open_shifts(db: Session, group_id: str) -> None:
    """New open shifts only for a team that has them on (Neil, Oct 28 2026).
    Ones already posted are left alone - nothing is lost."""
    g = db.query(ShiftGroup).filter(ShiftGroup.id == (group_id or "")).first()
    if g is not None and not _open_shifts_on(g):
        raise HTTPException(400, OPEN_SHIFTS_OFF.format(team=g.name or "this team"))


def _apply_teams_binding(g, body: "GroupIn") -> None:
    """Set the group's BOD/EOD destination from the body - a group chat, a
    channel (which must name its team), or nothing."""
    if body.teams_chat_id is None:
        return
    target = "channel" if (body.teams_target or "chat") == "channel" else "chat"
    cid = body.teams_chat_id[:200]
    team_id = (body.teams_team_id or "")[:200]
    if cid and target == "channel" and not team_id:
        raise HTTPException(400, "Pick the channel again - its team is missing.")
    g.teams_chat_id, g.teams_chat_name = cid, (body.teams_chat_name or "")[:200]
    g.teams_target = target if cid else "chat"
    g.teams_team_id = team_id if (cid and target == "channel") else ""
    g.teams_team_name = (body.teams_team_name or "")[:200] if (cid and target == "channel") else ""


def _clean_schedulers(db: Session, emails: list) -> str:
    out = list(dict.fromkeys(e.strip().lower() for e in emails if e and e.strip()))
    _check_people(db, out, roster=False)   # an off-schedule manager still schedules
    return json.dumps(out)


def _clean_members(db: Session, emails: list, existing=()) -> list:
    """Group membership is for ACTIVE people in People (Oct 2) - an inactive
    or deleted person on a team put an empty row on every grid. A NEW member
    must also be On the Schedule (11/03/2026); one already on the team who was
    taken off it stays a member - the membership is kept while they are off."""
    out = list(dict.fromkeys(e.strip().lower() for e in emails if e and e.strip()))
    kept = {(e or "").lower() for e in existing or ()}
    _check_people(db, [em for em in out if em in kept], roster=False)
    _check_people(db, [em for em in out if em not in kept])
    return out


@router.post("/shift-groups")
def create_shift_group(body: GroupIn, user: dict = Depends(require_shift_manage), db: Session = Depends(get_db)):
    company_id = _company_for_new(db, user, body.company_id)
    _require_company_manage(user, db, company_id, "Managing shift groups")
    if not body.name.strip():
        raise HTTPException(400, "Name is required")
    members = _clean_members(db, body.members)
    g = ShiftGroup(id=str(uuid.uuid4()), name=body.name.strip()[:80],
                   teams_chat_id="", teams_chat_name="", teams_target="chat", company_id=company_id,
                   created_by=user["email"], created_at=_now_iso())
    _apply_teams_binding(g, body)
    _apply_weather(db, g, body)
    _apply_group_flags(g, body)
    if body.schedulers is not None:
        g.scheduler_emails = _clean_schedulers(db, body.schedulers)
    g.sort_order = (int(body.sort_order) if body.sort_order is not None
                    else max([int(getattr(x, "sort_order", 0) or 0) for x in db.query(ShiftGroup).all()] or [0]) + 1)
    db.add(g)
    for em in members:
        db.add(ShiftGroupMember(id=str(uuid.uuid4()), group_id=g.id, employee_email=em))
    db.commit()
    _sgd.sync_group(db, g)
    db.commit()
    members = sorted({(m.employee_email or "").lower() for m in
                      db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == g.id).all()})
    return {"id": g.id, "name": g.name, "members": members, "sortOrder": int(g.sort_order or 0),
            "companyId": g.company_id or "", **_group_flags(g)}


@router.patch("/shift-groups/{group_id}")
def set_group_members(group_id: str, body: GroupIn, user: dict = Depends(require_shift_manage), db: Session = Depends(get_db)):
    g = db.query(ShiftGroup).filter(ShiftGroup.id == group_id).first()
    if not g:
        raise HTTPException(404, "Group not found")
    _require_company_manage(user, db, getattr(g, "company_id", "") or "", "Managing shift groups", group_id=g.id)
    if body.company_id is not None and (body.company_id or "").strip() != (getattr(g, "company_id", "") or ""):
        new_company = _company_for_new(db, user, body.company_id)
        _require_company_manage(user, db, new_company, "Moving a shift group to that company")
        g.company_id = new_company
    members = _clean_members(db, body.members, [m.employee_email for m in db.query(ShiftGroupMember)
                                                .filter(ShiftGroupMember.group_id == group_id).all()])
    if body.name.strip():
        g.name = body.name.strip()[:80]
    _apply_teams_binding(g, body)
    _apply_weather(db, g, body)
    _apply_group_flags(g, body)
    if body.schedulers is not None:
        g.scheduler_emails = _clean_schedulers(db, body.schedulers)
    if body.sort_order is not None:
        g.sort_order = int(body.sort_order)
    # Members the department added stay marked as such through the rewrite.
    auto = {(m.employee_email or "").lower() for m in db.query(ShiftGroupMember).filter(
        ShiftGroupMember.group_id == group_id, ShiftGroupMember.source == _sgd.AUTO).all()}
    db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == group_id).delete()
    for em in members:
        db.add(ShiftGroupMember(id=str(uuid.uuid4()), group_id=group_id, employee_email=em,
                                source=_sgd.AUTO if em in auto else ""))
    db.commit()
    _sgd.sync_group(db, g)
    db.commit()
    return {"ok": True}


class GroupMembersIn(BaseModel):
    add: List[str] = []
    remove: List[str] = []


@router.post("/shift-groups/{group_id}/members")
def change_group_members(group_id: str, body: GroupMembersIn, user: dict = Depends(require_shift_full),
                         db: Session = Depends(get_db)):
    """Add people to a team or take them off it, right from the schedule
    (Neil, Sep 30: "Add members"; dragging a person to another team is a
    remove here plus an add there). The team's own manager may do it too."""
    g = db.query(ShiftGroup).filter(ShiftGroup.id == group_id).first()
    if not g:
        raise HTTPException(404, "Team not found")
    if not _group_editable(db, user, g):
        raise HTTPException(403, "Only this team's manager or an administrator can change who is on it.")
    have = {(m.employee_email or "").lower() for m in
            db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == group_id).all()}
    add = _clean_members(db, body.add, have)
    if _grant_only(user):   # never someone from outside their company (review, 11/10/2026)
        mine = _company_people(db, user)
        if any(em not in have and em not in mine for em in add):
            raise HTTPException(403, "You can add only people of your own company to this team.")
    for em in add:
        if em not in have:
            db.add(ShiftGroupMember(id=str(uuid.uuid4()), group_id=group_id, employee_email=em))
            have.add(em)
    remove = {e.strip().lower() for e in body.remove if e and e.strip()}
    if remove:
        for m in db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == group_id).all():
            if (m.employee_email or "").lower() in remove:
                db.delete(m)
        have -= remove
    db.commit()
    return {"id": group_id, "members": sorted(have)}


class GroupMetaIn(BaseModel):
    name: Optional[str] = None
    archived: Optional[bool] = None


@router.patch("/shift-groups/{group_id}/meta")
def change_group_meta(group_id: str, body: GroupMetaIn, user: dict = Depends(require_shift_owner),
                      db: Session = Depends(get_db)):
    """Rename a team, or archive / restore it (Teams "archived teams": an
    archived team leaves the active list and the grid, its data stays)."""
    g = db.query(ShiftGroup).filter(ShiftGroup.id == group_id).first()
    if not g:
        raise HTTPException(404, "Team not found")
    if not _group_editable(db, user, g):
        raise HTTPException(403, "Only this team's manager or an administrator can change it.")
    if body.name is not None:
        if not body.name.strip():
            raise HTTPException(400, "Name the team.")
        g.name = body.name.strip()[:80]
    if body.archived is not None:
        g.archived = 1 if body.archived else 0
    db.commit()
    return {"id": g.id, "name": g.name, "archived": bool(g.archived)}


class GroupOrderIn(BaseModel):
    ids: List[str] = []


@router.post("/shift-groups/reorder")
@router.put("/shift-groups/order")
def reorder_groups(body: GroupOrderIn, user: dict = Depends(require_shift_manage), db: Session = Depends(get_db)):
    """Reorder Teams: the order the grid and the switcher list them in -
    sort_order 0..n in the order given; groups left out follow."""
    _require_unscoped_team(user, db)
    rank = {gid: i for i, gid in enumerate(body.ids)}
    for g in db.query(ShiftGroup).all():
        g.sort_order = rank.get(g.id, len(rank) + 1)
    db.commit()
    return {"ok": True}


def _role_teams_target(db: Session, email: str) -> dict:
    """The Teams destination set on this person's job role (Neil, 10/07: "it
    isn't even based on the person, it's based on a role"). A person holding
    several roles (one per company) gets the first, by name, that sets one."""
    gids = [m.group_id for m in db.query(NexusGroupMember.group_id)
            .filter(func.lower(NexusGroupMember.email) == email).all()]
    if not gids:
        return {}
    r = (db.query(NexusGroup)
         .filter(NexusGroup.id.in_(gids), NexusGroup.is_job_role == 1, NexusGroup.bod_chat_id != "")
         .order_by(NexusGroup.name).first())
    if not r:
        return {}
    channel = (r.bod_target or "") == "channel"
    if channel and not r.bod_team_id:
        return {}
    return {"type": "channel" if channel else "chat", "id": r.bod_chat_id, "name": r.bod_chat_name or "",
            "teamId": (r.bod_team_id or "") if channel else "", "teamName": (r.bod_team_name or "") if channel else "",
            "group": r.name, "source": "role"}


def _resolve_group_target(db: Session, email: str) -> dict:
    """Where this person's BOD/EOD/Break posts go: the Teams chat or channel
    set on their job role (Oct 7), else the one bound to their first shift
    group that has one (the older setting, kept as the fallback). The
    SERVER-SIDE source of truth, so a client that couldn't fetch it (a network
    blip) never loses the routing. {} when nothing is bound."""
    email = (email or "").lower()
    role = _role_teams_target(db, email)
    if role:
        return role
    group_ids = [m.group_id for m in db.query(ShiftGroupMember)
                 .filter(ShiftGroupMember.employee_email == email).all()]
    if not group_ids:
        return {}
    g = (db.query(ShiftGroup)
         .filter(ShiftGroup.id.in_(group_ids), ShiftGroup.teams_chat_id != "")
         .order_by(ShiftGroup.name).first())
    if not g:
        return {}
    return {"type": _target_of(g), "id": g.teams_chat_id, "name": g.teams_chat_name or "",
            "teamId": g.teams_team_id or "", "teamName": g.teams_team_name or "", "group": g.name,
            "source": "shift_group"}


@router.get("/my-chat")
def my_group_chat(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The Teams group chat this employee's group is bound to - where their
    BOD/EOD/Break messages should route. First group (with a binding) they belong
    to wins. Empty chatId means no binding → the client falls back to a picker."""
    t = _resolve_group_target(db, user["email"])
    return {"chatId": t.get("id", ""), "chatName": t.get("name", ""), "groupName": t.get("group", ""),
            "targetType": t.get("type", "chat"), "teamId": t.get("teamId", ""), "teamName": t.get("teamName", ""),
            "source": t.get("source", "")}


@router.delete("/shift-groups/{group_id}")
def delete_shift_group(group_id: str, user: dict = Depends(require_shift_manage), db: Session = Depends(get_db)):
    """Deleting a team drops its members and day notes; its shifts stay with
    the people they are on, just no longer under a team (Oct 2)."""
    if not group_id.strip():
        raise HTTPException(404, "Team not found")
    g = db.query(ShiftGroup).filter(ShiftGroup.id == group_id).first()
    _require_company_manage(user, db, (getattr(g, "company_id", "") or "") if g else "", "Managing shift groups",
                            group_id=group_id if g else "")
    db.query(ShiftGroup).filter(ShiftGroup.id == group_id).delete()
    db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == group_id).delete()
    db.query(ScheduleDayNote).filter(ScheduleDayNote.group_id == group_id).delete(synchronize_session=False)
    (db.query(ScheduledShift).filter(ScheduledShift.group_id == group_id)
       .update({"group_id": ""}, synchronize_session=False))
    db.commit()
    return {"ok": True}


class AssignIn(BaseModel):
    shift_id: str
    emails: List[str] = []


@router.post("/shift-assign")
def assign_shift(body: AssignIn, user: dict = Depends(require_shift_manage), db: Session = Depends(get_db)):
    """Bulk-assign a shift to a set of employees (typically a group's members).
    An empty shift_id clears the assignment."""
    now = _now_iso()
    scope = _visible_emails(db, user)   # scoped admins may only touch their own people
    # Out-of-scope people are skipped quietly (as always) BEFORE the company
    # check, so they never turn a request into a 400.
    emails = [em for em in dict.fromkeys(e.strip().lower() for e in body.emails if e.strip())
              if scope is None or em in scope]
    preset = db.query(Shift).filter(Shift.id == body.shift_id).first() if body.shift_id else None
    preset_company = (getattr(preset, "company_id", "") or "") if preset else ""
    if preset_company and emails:
        # A company's shift type goes on that company's people only; a
        # shared one ('') on anyone (Shifts Phase 0).
        people = {(e.work_email or "").lower(): e for e in
                  db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email).in_(emails)).all()}
        for em in emails:
            e = people.get(em)
            theirs = ((e.company if e else "") or "").strip()
            if theirs == preset_company:
                continue
            who = (f"{e.first_name or ''} {e.last_name or ''}".strip() if e else "") or em
            if not theirs:
                raise HTTPException(400, f"{who} is not in a company yet - set it in People first.")
            raise HTTPException(400, f"{who} is not in the company this shift type belongs to.")
    n = 0
    for em in emails:
        row = db.query(ShiftAssignment).filter(ShiftAssignment.employee_email == em).first()
        if not row:
            row = ShiftAssignment(id=str(uuid.uuid4()), employee_email=em)
            db.add(row)
        row.shift_id = body.shift_id or ""
        row.assigned_by = user["email"]
        row.assigned_at = now
        n += 1
    db.commit()
    return {"ok": True, "assigned": n}


@router.get("/shift-assignments")
def shift_assignments(user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    scope = _visible_emails(db, user)
    return {"assignments": {a.employee_email: a.shift_id
                            for a in db.query(ShiftAssignment).all()
                            if a.shift_id and (scope is None or (a.employee_email or "").lower() in scope)}}


# ── Weekly schedule grid (Teams-Shifts style) ────────────────────────────────

def _pending(row: ScheduledShift) -> dict:
    try:
        v = json.loads(getattr(row, "pending_json", "") or "")
    except (TypeError, ValueError):
        return {}
    return v if isinstance(v, dict) else {}


_MAX_ACTIVITIES = 12


_HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def _clean_color(v) -> str:
    """'' (use the preset's) or a #rrggbb color; anything else is a 400."""
    v = str(v or "").strip()
    if v and not _HEX_RE.match(v):
        raise HTTPException(400, "Color must look like #2563eb.")
    return v.lower()


def _acts(row: ScheduledShift) -> list:
    try:
        v = json.loads(getattr(row, "activities_json", "") or "[]")
    except (TypeError, ValueError):
        return []
    return v if isinstance(v, list) else []


def _clean_activities(items) -> list:
    """[{start, end, label, paid}] from the client -> a checked, sorted list.
    A bad time is a 400 (the dialog only offers valid ones); blank rows drop
    out. `paid` defaults to true; an unpaid activity (lunch) is what drives
    the shift's unpaid break (_unpaid_minutes, Oct 2)."""
    out = []
    for a in (items or [])[:_MAX_ACTIVITIES]:
        if not isinstance(a, dict):
            continue
        start, end = str(a.get("start") or "")[:5], str(a.get("end") or "")[:5]
        label = str(a.get("label") or "").strip()[:40]
        if not (start or end or label):
            continue
        if not (_HHMM_RE.match(start) and _HHMM_RE.match(end)):
            raise HTTPException(400, "Each activity needs a start and end time.")
        paid = a.get("paid")
        out.append({"start": start, "end": end, "label": label or "Activity",
                    "paid": True if paid is None else bool(paid)})
    return sorted(out, key=lambda a: a["start"])


def _unpaid_minutes(acts: list):
    """Sum of the unpaid activities' minutes, or None when every activity is
    paid (then the shift's own break_min stands, as before)."""
    unpaid = [a for a in (acts or []) if isinstance(a, dict) and a.get("paid") is False]
    if not unpaid:
        return None
    return _clamp_break(sum(_shift_minutes(a.get("start") or "", a.get("end") or "") for a in unpaid))


def _break_for(acts: list, break_min: int) -> int:
    """The unpaid minutes of a shift: its unpaid activities when it has any,
    else the break the client gave."""
    derived = _unpaid_minutes(acts)
    return break_min if derived is None else derived


_DEFAULT_TEAM_TZ = "America/Los_Angeles"


def _team_tz(db: Session) -> str:
    """The team time zone (shift settings) - what a shift with no zone of its
    own and no preset runs on."""
    from routers.shift_requests import get_settings as _sr_settings
    return _sr_settings(db).get("timeZone") or _DEFAULT_TEAM_TZ


def _shift_zones(db: Session, shifts=(), companies: dict = None, teams: dict = None):
    """zone_of(email, group_id): the team time zone of a shift with no zone of
    its own - the person's company's, or for an open shift (no email) its
    team's company's (01/01/2027: every new shift was stamped with the
    organization's zone, so a company with its own ran Late and no-shows on
    the wrong clock). `shifts` = the (email, group_id) pairs it will be asked
    about: one read of the people, one of the teams and one of each company's
    settings, however many shifts. `companies` / `teams` ({email / team id:
    company id}) save those reads when the caller holds them."""
    from routers.shift_requests import get_settings as _sr_settings
    pairs = [((em or "").strip().lower(), gid or "") for em, gid in shifts]
    if companies is None:
        import shift_expect
        companies = shift_expect.companies_of(db, {em for em, _g in pairs if em})
    if teams is None:
        open_on = {gid for em, gid in pairs if gid and not em}
        teams = {g.id: g.company_id or "" for g in db.query(ShiftGroup.id, ShiftGroup.company_id)
                 .filter(ShiftGroup.id.in_(open_on)).all()} if open_on else {}
    zones = {}

    def zone_of(email: str = "", group_id: str = "") -> str:
        em = (email or "").strip().lower()
        cid = (companies.get(em) if em else teams.get(group_id or "")) or ""
        if cid not in zones:
            zones[cid] = _sr_settings(db, cid, memo=True).get("timeZone") or _DEFAULT_TEAM_TZ
        return zones[cid]
    return zone_of


def _zone_of_row(db: Session, row) -> str:
    """_shift_zones for one placed shift."""
    em, gid = row.employee_email or "", getattr(row, "group_id", "") or ""
    return _shift_zones(db, [(em, gid)])(em, gid)


def _shift_tz(row, preset, team_tz: str) -> str:
    """placement -> preset -> team setting (the contract's read-time rule)."""
    return ((getattr(row, "timezone", "") or "").strip()
            or ((preset.timezone or "") if preset is not None else "")
            or team_tz or _DEFAULT_TEAM_TZ)


def _sched_dict(row: ScheduledShift, presets: dict, effective: bool = False, team_tz: str = "") -> dict:
    """One placed shift. Staff get the PUBLISHED values. `effective=True` is the
    scheduler's view: unshared changes applied, marked `hasChanges`, and a
    pending removal marked `pendingDelete` - both count as unpublished.
    `team_tz` resolves `timeZone` for a shift with no zone and no preset."""
    pend = _pending(row) if effective else {}
    removing = bool(effective and getattr(row, "pending_delete", 0))
    shift_id = pend.get("shiftId", row.shift_id)
    p = presets.get(shift_id)
    start, end = pend.get("start", row.start_hhmm), pend.get("end", row.end_hhmm)
    acts = pend.get("activities", _acts(row))
    acts = [{"paid": True, **a} for a in acts if isinstance(a, dict)]
    break_min = _break_for(acts, int(pend.get("breakMin", getattr(row, "break_min", 0)) or 0))
    # Weather Call (Oct 2026): a cancelled day stays on the grid, struck
    # through, and counts no paid hours.
    weather_status = getattr(row, "weather_status", "") or ""
    return {"id": row.id, "email": row.employee_email, "date": row.work_date,
            "shiftId": shift_id, "start": start, "end": end,
            "label": pend.get("label", row.label), "note": pend.get("note", row.note),
            "published": bool(row.published) and not pend and not removing,
            "hasChanges": bool(pend), "pendingDelete": removing,
            # What the team sees now, for an edit not shared yet - the Shift
            # Planner's block says "was 8:00a - 4:30p" (Oct 30 2026).
            "was": {"start": row.start_hhmm, "end": row.end_hhmm, "label": row.label or ""} if pend else None,
            "openSlots": int(pend.get("openSlots", getattr(row, "open_slots", 0)) or 0),
            "weatherStatus": weather_status,
            "weatherDecisionId": getattr(row, "weather_decision_id", "") or "",
            "breakMin": break_min,
            "paidMin": 0 if weather_status == "cancelled" else max(0, _shift_minutes(start, end) - break_min),
            "activities": acts,
            "groupId": getattr(row, "group_id", "") or "",
            # Where it is worked: '' = the team's site (jobsites.py).
            "jobsite": getattr(row, "jobsite", "") or "",
            "timeZone": _shift_tz(row, p, team_tz),
            "ownColor": pend.get("color", getattr(row, "color", "") or "") or "",
            # '' = no preset: the team's zone (shift settings) applies.
            "timezone": (p.timezone or "") if p else "",
            "code": (p.code or p.name) if p else "",
            # The shift type's own name, shown under the time when the shift has
            # no label of its own (Visesh, 10/02: "the shift name is gone").
            "shiftName": (p.name or "") if p else "",
            "color": pend.get("color", getattr(row, "color", "") or "") or (p.color if p else "#64748b")}


def _first_group_of(db: Session, email: str) -> str:
    """The first team (by the managers' order, then name) a person is on -
    the default team of a new assigned shift."""
    email = (email or "").lower()
    if not email:
        return ""
    gids = {m.group_id for m in db.query(ShiftGroupMember)
            .filter(func.lower(ShiftGroupMember.employee_email) == email).all()}
    for g in _ordered_groups(db):
        if g.id in gids:
            return g.id
    return ""


def _resolve_group(db: Session, group_id, email: str, open_shift: bool) -> str:
    """The team a new placement goes under: the one given (it must exist),
    else the person's first team; an OPEN shift must name one (Oct 2)."""
    gid = (group_id or "").strip()
    if gid:
        if not db.query(ShiftGroup.id).filter(ShiftGroup.id == gid).first():
            raise HTTPException(400, "Team not found.")
        if open_shift:
            _require_open_shifts(db, gid)
        return gid
    if open_shift:
        raise HTTPException(400, "Pick a team for the open shift.")
    return _first_group_of(db, email)


def _dup_check(db: Session, email: str, day: str, start: str, end: str, exclude_id: str = "",
               group_id: str = "") -> None:
    """409 when the same person already has that day + start + end on the
    schedule (Oct 2, Shifts QA B2-7: PROD held exact duplicates). An open
    shift is the same slot only within its team. Rows on their way out do
    not count. Uncommitted rows are not seen (autoflush off) - bulk and
    import keep their own set."""
    q = (db.query(ScheduledShift.id)
         .filter(func.lower(ScheduledShift.employee_email) == (email or "").lower(),
                 ScheduledShift.work_date == day, ScheduledShift.start_hhmm == start,
                 ScheduledShift.end_hhmm == end, ScheduledShift.pending_delete == 0))
    if not email:
        q = q.filter(ScheduledShift.group_id == (group_id or ""))
    if exclude_id:
        q = q.filter(ScheduledShift.id != exclude_id)
    if q.first():
        # Who and when, in words (12/29/2026, the planner review: "Already
        # on the schedule for that day" named nobody - in a list of shifts
        # sent at once nobody could tell which one it was).
        when = f"{_us_day(day)}, {_hm12(start)} - {_hm12(end)}"
        if email:
            raise HTTPException(409, f"{_person_words(db, email)} is already on the schedule for {when}.")
        raise HTTPException(409, f"That team already has an open shift on the schedule for {when}.")


def _person_words(db: Session, email: str) -> str:
    """A person's name for a sentence a scheduler reads - the name the
    planner's own rows show (display name, else first and last), else the
    address as it was given. Read only when a refusal is being worded."""
    em = (email or "").strip().lower()
    e = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em).first() if em else None
    if e is not None:
        name = (e.display_name or "").strip() or f"{e.first_name or ''} {e.last_name or ''}".strip()
        if name:
            return name
    return em or "That person"


OUTSIDE_TEAM = "Outside your team"


def _outside_team_words(db: Session, user: dict, row=None, email: str = "") -> str:
    """Why a shift (`row`) or a person (`email`) is not the caller's to
    schedule (12/29/2026, the planner review). It always starts "Outside
    your team" - the words the planner and the Nexus MCP already show.

    It says WHO and WHEN only for what the caller may already SEE on the
    planner - the week read's own rule, `_schedule_read_scope`: a teammate's
    shift they can read and not change, the open shift of a team on their
    screen. For anyone or anything else it is the bare "Outside your team":
    a refusal must not be a way to look up a name by address, a date by a
    shift's id, or whether an address exists at all - so nothing is added
    and nothing the caller sent is said back (review, 12/29/2026)."""
    em = ((getattr(row, "employee_email", "") if row is not None else email) or "").strip().lower()
    members = db.query(ShiftGroupMember).all()
    seen = _schedule_read_scope(db, user, _visible_emails(db, user), member_rows=members)
    if em:
        if seen is not None and em not in seen:
            return OUTSIDE_TEAM
        who = _person_words(db, em)
        if row is None:
            return f"{OUTSIDE_TEAM} - {who} is not someone you can schedule."
        return f"{OUTSIDE_TEAM} - {who}'s shift on {_us_day(row.work_date)} is not yours to change."
    if row is None:
        return OUTSIDE_TEAM
    # An open shift: on the caller's screen when its team has someone they
    # may see on it, or is one they are named Scheduler on (read_schedule).
    gid = getattr(row, "group_id", "") or ""
    on_screen = seen is None or (bool(gid) and (
        gid in _my_scheduled_groups(user)
        or any((m.group_id or "") == gid and (m.employee_email or "").lower() in seen for m in members)))
    if not on_screen:
        return OUTSIDE_TEAM
    return (f"{OUTSIDE_TEAM} - the open shift on {_us_day(row.work_date)} was posted by another manager "
            "for a team you do not schedule.")


def _lock_shift_day(db: Session, email: str, day: str, group_id: str = "") -> None:
    """Serialize the writes that put a shift on one person's day (an open
    shift: on one team's day) for this transaction (12/29/2026, the planner
    review). `_dup_check` reads, then the route inserts: two clicks, or a
    request the browser sent twice, both passed the check and both wrote -
    the exact duplicates the check exists to stop (Oct 2, B2-7). The same
    transaction-scoped advisory lock as `_lock_person` (never a session
    lock - the 6543 pooler would hold that forever): the second waits for
    the first's commit and then sees its row. Take it BEFORE `_dup_check`.
    SQLite is single-writer, so nothing to do."""
    try:
        dialect = db.get_bind().dialect.name
    except Exception:
        dialect = ""
    if dialect == "postgresql":
        who = (email or "").strip().lower() or f"open:{(group_id or '').strip()}"
        db.execute(_sa_text("select pg_advisory_xact_lock(hashtext(:k))"),
                   {"k": f"shift-day:{who}:{(day or '')[:10]}"})


# ── Schedule conflicts (Sep 28, Teams parity) ─────────────────────────────
# Teams Shifts warns - without blocking - when a shift overlaps another one,
# lands on time off, or on a holiday. Same here: the grid marks the shift and
# the Add/Edit Shift dialog says why, but saving is still the manager's call.

def _hm12(hhmm: str) -> str:
    try:
        h, m = (int(x) for x in (hhmm or "")[:5].split(":"))
    except ValueError:
        return hhmm or ""
    return f"{(h % 12) or 12}:{m:02d} {'AM' if h < 12 else 'PM'}"


def _interval(date_iso: str, start: str, end: str):
    """(start, end) datetimes of a shift; an end at or before the start runs
    past midnight into the next day."""
    try:
        d = datetime.strptime(date_iso[:10], "%Y-%m-%d")
        s = d.replace(hour=int(start[:2]), minute=int(start[3:5]))
        e = d.replace(hour=int(end[:2]), minute=int(end[3:5]))
    except (ValueError, TypeError, IndexError):
        return None
    if e == s:
        return None      # zero-length (QA D3): not a 24-hour shift, overlaps nothing
    if e < s:
        e += timedelta(days=1)
    return s, e


_WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def _avail_dict(r: ShiftAvailability) -> dict:
    return {"weekday": int(r.weekday), "kind": r.kind, "start": r.start_hhmm or "",
            "end": r.end_hhmm or "", "note": r.note or ""}


def _avail_date_dict(r: ShiftAvailabilityDate) -> dict:
    return {"id": r.id, "date": r.date, "kind": r.kind, "start": r.start_hhmm or "",
            "end": r.end_hhmm or "", "note": r.note or ""}


def _avail_prefs_dict(p: ShiftAvailabilityPref) -> dict:
    return {"preferredHoursWeek": max(0, int(p.preferred_hours_week or 0)) if p is not None else 0,
            "maxHoursWeek": max(0, int(p.max_hours_week or 0)) if p is not None else 0}


def _availability_prefs(db: Session, emails) -> dict:
    """{email: {preferredHoursWeek, maxHoursWeek}} for the people who set
    either (Phase 3b); nobody else has a key."""
    emails = [e for e in emails if e]
    out = {}
    if not emails:
        return out
    for p in db.query(ShiftAvailabilityPref).filter(ShiftAvailabilityPref.employee_email.in_(emails)).all():
        d = _avail_prefs_dict(p)
        if d["preferredHoursWeek"] or d["maxHoursWeek"]:
            out[(p.employee_email or "").lower()] = d
    return out


def _availability(db: Session, emails) -> dict:
    """{email: [availability rows]} - weekdays with no row are open. Each
    row is one of (Shifts Phase 3b, Oct 14 2026):
      {weekday, kind, start, end, note}        the weekly pattern (first)
      {id, date, kind, start, end, note}       one date, which wins over the
                                               weekday rule for that date
      {kind: 'prefs', preferredHoursWeek,
       maxHoursWeek}                           at most one, last, only when
                                               either figure is set - the
                                               grid's person cell reads it
    Readers that match on `weekday` (the grid, _shift_conflicts) skip the
    other two shapes by construction."""
    emails = [e for e in emails if e]
    out = {}
    if not emails:
        return out
    for r in (db.query(ShiftAvailability).filter(ShiftAvailability.employee_email.in_(emails))
              .order_by(ShiftAvailability.weekday).all()):
        out.setdefault((r.employee_email or "").lower(), []).append(_avail_dict(r))
    for r in (db.query(ShiftAvailabilityDate).filter(ShiftAvailabilityDate.employee_email.in_(emails))
              .order_by(ShiftAvailabilityDate.date, ShiftAvailabilityDate.start_hhmm).all()):
        out.setdefault((r.employee_email or "").lower(), []).append(_avail_date_dict(r))
    for em, prefs in _availability_prefs(db, emails).items():
        out.setdefault(em, []).append({"kind": "prefs", **prefs})
    return out


def _shift_conflicts(item: dict, others: list, timeoff: list, holidays: dict, avail: list = None) -> list:
    """Why this placed shift may be a mistake, as sentences. `item`/`others`
    are _sched_dict-shaped (date/start/end/id); `timeoff` is the person's
    approved/pending requests (startDate/endDate/status/type and, for part of
    a day, startTime/endTime); `holidays` is {date: {name, type}}."""
    me = _interval(item["date"], item["start"], item["end"])
    if not me:
        return []
    out = []
    for o in others:
        if o.get("id") == item.get("id") or o.get("pendingDelete"):
            continue
        iv = _interval(o["date"], o["start"], o["end"])
        if iv and iv[0] < me[1] and me[0] < iv[1]:
            when = datetime.strptime(o["date"], "%Y-%m-%d").strftime("%m/%d/%Y")
            out.append(f"Overlaps another shift ({_hm12(o['start'])} - {_hm12(o['end'])} on {when}).")
    day = item["date"]
    for t in timeoff:
        if not (t["startDate"] <= day <= t["endDate"]):
            continue
        kind = (t.get("type") or "time off").replace("_", " ")
        pending = t.get("status") == "pending"
        if t.get("startTime") and t.get("endTime"):
            iv = _interval(t["startDate"], t["startTime"], t["endTime"])
            if not (iv and iv[0] < me[1] and me[0] < iv[1]):
                continue
            span = f"{_hm12(t['startTime'])} - {_hm12(t['endTime'])}"
            out.append(f"Overlaps {'requested' if pending else 'approved'} time off ({kind}, {span}).")
        else:
            out.append(f"{'Time off requested' if pending else 'On approved time off'} that day ({kind}).")
    h = (holidays or {}).get(day)
    if h:
        out.append(f"{'Half-day holiday' if h.get('type') == 'half_day' else 'Company holiday'}: {h.get('name') or 'Holiday'}.")
    wd = datetime.strptime(day, "%Y-%m-%d").weekday()
    # A row for THIS date (Phase 3b) wins over the weekday pattern: "not this
    # Tuesday" or "only 9-1 this Tuesday" replaces "Tuesdays" entirely, so an
    # available date never also warns about the usual Tuesday rule.
    dated = [a for a in avail or [] if a.get("date") == day]
    weekly = [a for a in avail or [] if "weekday" in a and a["weekday"] == wd] if not dated else []
    for a in dated + weekly:
        on = _us_date(day) if a.get("date") else f"{_WEEKDAYS[wd]}s"
        if a["kind"] == "unavailable":
            out.append(f"Marked unavailable on {on}" + (f" ({a['note']})" if a.get("note") else "") + ".")
        elif a["kind"] == "available":
            win = _interval(day, a["start"], a["end"])
            if win and not (win[0] <= me[0] and me[1] <= win[1]):
                out.append(f"Outside their availability on {on} ({_hm12(a['start'])} - {_hm12(a['end'])}).")
    return out


def _timeoff_dict(t, priv: "_TimeoffPrivacy" = None) -> dict:
    """Time off as the schedule grid carries it. A confidential request shows
    only to its viewers (_TimeoffPrivacy); everyone else gets "time off" with
    no note - and the conflict warnings built from it say only that too."""
    st, et = getattr(t, "start_time", "") or "", getattr(t, "end_time", "") or ""
    out = {"id": t.id, "email": t.employee_email, "startDate": t.start_date, "endDate": t.end_date,
           "type": t.type, "status": t.status, "note": t.note or "",
           "startTime": st, "endTime": et, "allDay": not (st and et),
           "confidential": _is_confidential(t), "redacted": False}
    if priv is not None and not priv.can_see(t):
        out.update(note="", redacted=True)
    return out


def _schedule_read_scope(db: Session, user: dict, write_scope, all_groups=None, member_rows=None):
    """Who the shift planner SHOWS this caller (Neil, 11/04/2026: a manager
    sees their own teams, not every team in the company). None = everyone.

      - Administrator and up: their `write_scope` as is - a Super
        Administrator (or a member of a global-admin group) everyone, an
        Administrator their companies' people (company-walled once the switch is on).
      - An unrestricted People grant (HR's own office, write_scope None):
        everyone, as before - HR reads the whole schedule.
      - Everyone else (managers, group schedulers, a company-limited People
        grant): the members of the teams (shift groups) they are ON, are
        named scheduler of, or have one of their own people in - plus
        everyone they may change (their direct reports, backups, grant
        scope) and themself. Before 11/04/2026 every manager read the whole
        company's planner.

    Only what is SHOWN narrows here; `write_scope` still decides what may be
    changed and every write route keeps enforcing it. `all_groups` /
    `member_rows` (ShiftGroup rows, ShiftGroupMember rows) are the caller's
    one read of them, so the planner does not ask the database twice."""
    if write_scope is None or int(user.get("level", 0) or 0) >= 4:
        return write_scope
    me = (user.get("email") or "").lower()
    # write_scope below level 4 already holds the caller, their direct
    # reports and the people they are Backup Manager for (_visible_emails).
    mine = set(write_scope) | {me}
    # A live approver delegation: the stand-in sees the people whose time
    # off they now decide (approval_delegation.py), never changes them.
    import approval_delegation
    mine |= {(e or "").lower() for e in approval_delegation.delegated_people(db, user.get("email") or "")}
    if all_groups is None:
        all_groups = db.query(ShiftGroup).all()
    if member_rows is None:
        member_rows = db.query(ShiftGroupMember).all()
    rows = [((m.group_id or ""), (m.employee_email or "").lower()) for m in member_rows if m.employee_email]
    team_ids = {gid for gid, em in rows if em in mine}
    team_ids |= {g.id for g in all_groups if me in _schedulers(g)}
    team_ids &= {g.id for g in all_groups if not int(getattr(g, "archived", 0) or 0)}
    return mine | {em for gid, em in rows if gid in team_ids}


def _can_write_schedule(user: dict, db: Session) -> bool:
    """True if the caller can BUILD schedules - the audience that sees
    unpublished DRAFT shifts and can publish them. Everyone else reading the
    grid sees only published shifts, which matches Teams Shifts: staff see a
    schedule only once the manager shares it."""
    # Managers, or a Shift Planner Editor (11/10/2026) - the same rule as
    # require_schedule_write. A group scheduler or HR editor without either
    # reads the PUBLISHED schedule, like staff, and sees no drafts.
    return can_build_schedule(user)


def _locked_shift(db: Session, sched_id: str):
    """One shift, locked, AS IT IS NOW - or None. `populate_existing` matters
    (12/29/2026, the second review): when the session already held the shift -
    the assistant reads it before it calls these routes - the locked read
    waited for a Share to finish and then handed back the copy from BEFORE it,
    and a shift just shared was deleted, or changed live, as if a draft."""
    return (db.query(ScheduledShift).filter(ScheduledShift.id == sched_id)
            .populate_existing().with_for_update().first())


def _locked_to_share(db: Session, query) -> list:
    """The rows of `query` (`_unshared_query`) locked for a Share, as they are
    now. A Share cancels the shift requests about what it edits or removes,
    so it follows the one lock order (shift_requests.lock_requests_for_shifts):
    those requests first, then the shifts. It used to take the shifts first
    and could deadlock with an Approve or an Assign - the share failed whole
    (second review, 12/29/2026)."""
    from routers.shift_requests import lock_requests_for_shifts
    seen = query.filter(ScheduledShift.published == 1).with_entities(ScheduledShift.id).all()
    if seen:
        lock_requests_for_shifts(db, [i for (i,) in seen])
    return query.order_by(ScheduledShift.id).populate_existing().with_for_update().all()


def _emptied_open_shift(row) -> bool:
    """An open shift with no slot left for anyone. One can stand while an
    unshared edit adds slots to it (assign_open_shift); without that edit it
    is nothing - staff cannot ask for it and nobody can be put on it."""
    return not (row.employee_email or "").strip() and int(row.open_slots or 0) < 1 and not _pending(row)


SCHEDULE_BUSY = ("Some of these shifts are being shared or changed by someone else right now. "
                 "Nothing was changed - try again in a moment.")


def _locked_now(db: Session, query) -> list:
    """`query.all()` with every row it returns locked for this transaction -
    or a 409 at once when someone else holds one of them (12/29/2026, the
    planner review). For the writers that change MANY shifts (Clear, Discard,
    a fill or a copy that replaces): they read their rows with no lock and
    could change a shift in the middle of a Share - a draft the share had
    just published was deleted outright, with nobody told.

    NOWAIT, not a wait: Share locks its rows in whatever order the database
    reads them, and a second writer WAITING on many rows in another order
    can deadlock with it. One that never waits cannot; it answers "try
    again" and has changed nothing. SQLite ignores the lock."""
    try:
        return query.with_for_update(nowait=True).all()
    except OperationalError as e:
        if getattr(getattr(e, "orig", None), "pgcode", "") == "55P03":   # lock_not_available
            db.rollback()
            raise HTTPException(409, SCHEDULE_BUSY)
        raise


def _lock_rows(db: Session, rows: list) -> list:
    """Lock exactly these shifts (`_locked_now`) and bring each up to what
    the database holds now; the ones that are gone since they were read are
    left out. The same objects come back, so a caller's own lists of them
    are fresh too - it drops the missing ones and looks again at whatever
    made a row eligible (a row someone else has since marked for removal)."""
    ids = [r.id for r in rows if getattr(r, "id", None)]
    found = set()
    for i in range(0, len(ids), 500):
        found |= {r.id for r in _locked_now(db, db.query(ScheduledShift)
                                            .filter(ScheduledShift.id.in_(ids[i:i + 500])).populate_existing())}
    return [r for r in rows if r.id in found]


def _my_scheduled_groups(user: dict) -> set:
    """The teams the caller is named Scheduler on - the same list
    `require_own_team` checks, read once by the schedule dependency
    (`_with_shift_scope`) and carried on the user dict."""
    return {g for g in (user.get("_sched_groups") or ()) if g}


def _open_row_mine(row, scope, user) -> bool:
    """May this caller touch an OPEN shift (no employee)? A scoped manager
    (direct reports / a group) may change the open shifts they created;
    unscoped schedulers (administrators, an unrestricted People grant) any
    of them (Sep 29 - before this, any manager could edit, delete or publish
    every open shift company-wide).

    And the open shifts of a team they are named Scheduler on (12/29/2026,
    the planner review): an open shift carries its team (`group_id`, Oct 2),
    and the second scheduler of a team got "posted by another manager" on
    their own team's slot and could not share it. The team rule is the one
    `require_own_team` already uses for posting an open shift - a named
    Scheduler - so a Shift Planner grant still acts only on its own teams
    and a manager with no team of their own gains nothing."""
    if scope is None or (getattr(row, "created_by", "") or "").lower() == (user.get("email") or "").lower():
        return True
    gid = getattr(row, "group_id", "") or ""
    return bool(gid) and gid in _my_scheduled_groups(user)


def _row_in_scope(row, scope, user) -> bool:
    em = (row.employee_email or "").lower()
    if em:
        return scope is None or em in scope
    return _open_row_mine(row, scope, user)


@router.get("/schedule")
def read_schedule(start: str, end: str, user: dict = Depends(require_schedule_read),
                  db: Session = Depends(get_db)):
    """Everything the grid needs for a date range: visible employees (scoped),
    shift presets, groups, the placed shifts, and time off to overlay. Drafts
    (unpublished shifts) are returned only to schedulers who can publish them."""
    # Your own teams only (Neil, 11/04/2026: managers on the Operations Team
    # were seeing every other team's planner - "a lot of bloat and it's
    # unneeded"). This replaces the Sep 30 "a manager reads the whole
    # schedule": what a caller READS is `_schedule_read_scope` - a Super
    # Administrator everyone, an Administrator their companies, everyone
    # else the teams they are on, schedule or have reports in. `write_scope`
    # - their direct reports plus the teams they are named scheduler of - is
    # still what they may change (canEdit), and the write routes keep
    # enforcing it.
    write_scope = _visible_emails(db, user)
    # The teams and their members, read ONCE for the whole call (11/04/2026,
    # "the shifts module needs to be very snappy": this read used to ask for
    # the groups and the caller's scope again for every team on screen).
    all_groups = _ordered_groups(db)
    member_rows = db.query(ShiftGroupMember).all()
    scope = _schedule_read_scope(db, user, write_scope, all_groups, member_rows)
    can_write = _can_write_schedule(user, db)
    me_email = (user.get("email") or "").lower()
    # _group_editable's rule, worked out once: a manager whose own scope
    # (without the group-scheduler extra) is the whole company, or a
    # manager named that team's scheduler.
    if not can_manage_shifts(user) or _grant_only(user):
        wide_editor = False
    elif user.get("_group_scheduler"):
        wide_editor = _visible_emails(db, {k: v for k, v in user.items() if k not in ("_sched_extra", "_group_scheduler")}) is None
    else:
        # A manager's `write_scope` is their own scope plus their teams'
        # members (_visible_emails: None if the base is None, else base |
        # extra), so it is the whole company exactly when their own scope
        # is - no second read of it (12/29/2026, the planner review: this
        # asked for the caller's reports and companies a second time).
        wide_editor = write_scope is None
    # One read of People: rows are ACTIVE, not-deleted employees only (Oct 2,
    # Shifts QA B2-10); names still resolve for anyone a shift points at.
    all_people = {(e.work_email or "").lower(): e for e in db.query(NexusEmployee).all() if e.work_email}
    names = {em: ((e.display_name or "").strip() or f"{e.first_name} {e.last_name}".strip())
             for em, e in all_people.items()}
    import shift_roster
    people = {em: e for em, e in all_people.items() if shift_roster.on_schedule(e)}
    # Active but switched off (11/03/2026): no row, listed at the grid's foot.
    off_schedule = [{"email": em, "name": names.get(em, em),
                     "canEdit": can_write and (write_scope is None or em in write_scope)}
                    for em, e in sorted(all_people.items(), key=lambda kv: names.get(kv[0], kv[0]).lower())
                    if _is_active_emp(e) and not shift_roster.is_switched_on(e) and (scope is None or em in scope)]
    if scope is None:
        emails = sorted(people.keys(), key=lambda em: names.get(em, em).lower())
    else:
        emails = sorted(em for em in scope if em in people)
    # Photos, Teams display names and location for the grid's rows (Neil,
    # Sep 29: "get everyone's profile picture in", "see by locations also").
    employees = [{"email": em, "name": names.get(em, em),
                  "photoUrl": getattr(people.get(em), "photo_url", "") or "",
                  "location": (getattr(people.get(em), "location", "") or "").strip(),
                  "contractor": (getattr(people.get(em), "employment_type", "") or "") == "contractor",
                  "canEdit": can_write and (write_scope is None or em in write_scope)} for em in emails]

    presets = {s.id: s for s in db.query(Shift).all()}
    from routers.shift_requests import get_settings as _sr_settings
    # The grid's week start and zone: the company's own when everyone on it is
    # in one company, else the organization's (01/01/2027). The rules below
    # read the same rows (12/29/2026).
    on_grid = {(people[em].company or "").strip() for em in emails} - {""}
    cfg = _sr_settings(db, on_grid.pop() if len(on_grid) == 1 else "", memo=True)
    team_tz = cfg.get("timeZone") or _DEFAULT_TEAM_TZ
    zone_of = _shift_zones(db, companies={em: (e.company or "").strip() for em, e in all_people.items()},
                           teams={g.id: getattr(g, "company_id", "") or "" for g in all_groups})
    members = {}
    for m in member_rows:
        em = (m.employee_email or "").lower()
        if em in people and (scope is None or em in scope):
            members.setdefault(m.group_id, []).append(em)
    sites = _site_map(db)
    groups = [{"id": g.id, "name": g.name, "members": members.get(g.id, []),
               "archived": bool(getattr(g, "archived", 0)), "sortOrder": int(getattr(g, "sort_order", 0) or 0),
               "canEdit": wide_editor or (me_email in _schedulers(g) and (
                   _shift_rank(user) >= GRANT_FULL if _grant_only(user) else can_manage_shifts(user))),
               **_group_weather(g, sites), **_group_flags(g)}
              for g in all_groups]
    if scope is not None:
        # Only the caller's own teams: one with someone they may see on it,
        # or one they are named scheduler of (an empty team they run).
        # An Administrator also keeps the (still empty) teams of their own
        # companies, so a team they just made is there to fill.
        mine = {g.id for g in all_groups if me_email in _schedulers(g)}
        if int(user.get("level", 0) or 0) >= 4:
            from auth import company_scope
            cscope = company_scope(user, db) or set()
            mine |= {g.id for g in all_groups if (g.company_id or "") in cscope or not (g.company_id or "")}
        groups = [g for g in groups if g["members"] or g["id"] in mine]
    group_ids = [g["id"] for g in groups]
    # Weather by department (10/29/2026): on the schedule, weatherAlerts says
    # whether the weather applies to the group at all - its own switch AND a
    # member in a department with Weather Calls on - so an office team gets
    # no "set a work site" note. The groups editor keeps the raw switch.
    import weather_scope
    _wsc = weather_scope.scope(db)
    for g in groups:
        g["weatherAlerts"] = bool(g.get("weatherAlerts")) and _wsc.has_weather_people(g["id"])

    q = (db.query(ScheduledShift)
         .filter(ScheduledShift.work_date >= start, ScheduledShift.work_date <= end))
    if scope is not None:
        # Assigned shifts for the caller's people PLUS the OPEN shifts
        # (unassigned slots, employee_email == '') of their own teams, or
        # ones they made - never another team's slots (11/04/2026).
        me = (user.get("email") or "").lower()
        q = q.filter((ScheduledShift.employee_email.in_(list(scope))) |
                     ((ScheduledShift.employee_email == "") &
                      (ScheduledShift.group_id.in_(group_ids) | (func.lower(ScheduledShift.created_by) == me))))
    if not can_write:
        q = q.filter(ScheduledShift.published == 1)   # staff see only SHARED shifts
    # Whoever only reads the schedule sees an open shift while it has a slot shared (12/29/2026).
    rows = [r for r in q.all() if ((r.employee_email or "").lower() in people if r.employee_email
                                   else can_write or int(r.open_slots or 0) > 0)]
    scheduled = [_sched_dict(r, presets, effective=can_write, team_tz=zone_of(r.employee_email, r.group_id)) for r in rows]
    for r, sd in zip(rows, scheduled):
        # Another manager's open slot, or another team's shift, shows but is
        # read-only (Sep 29 / Sep 30).
        sd["canEdit"] = can_write and _row_in_scope(r, write_scope, user)
    open_shifts = [s for s in scheduled if not s["email"]]

    tq = (db.query(TimeOffRequest)
          .filter(TimeOffRequest.status.in_(["approved", "pending"]),
                  TimeOffRequest.start_date <= end, TimeOffRequest.end_date >= start))
    if scope is not None:
        tq = tq.filter(TimeOffRequest.employee_email.in_(list(scope)))
    _priv = _TimeoffPrivacy(db, user.get("email"))
    timeoff = [_timeoff_dict(t, _priv) for t in tq.all() if (t.employee_email or "").lower() in people]

    # Company holidays, per visible employee (Pranshu, Sep 22: "fetch the
    # holiday in shifts so that HR is aware of the holiday through shifts
    # also") - reuses the exact same company+country match payroll already
    # uses (_company_holidays_for_employee), so a holiday only shows against
    # the employees it actually applies to, not the whole schedule at once
    # (two teams on this grid can be on different companies/countries with
    # different calendars).
    holidays = _company_holidays_for_many(db, {em: people[em] for em in emails if em in people}, start, end)

    # Each person's usual hours (their default preset). Not a shift on the
    # schedule - the grid shows it faintly on days with nothing placed, the
    # same way My Shifts does, so both screens say the same thing.
    usual = {}
    if emails:
        for a in db.query(ShiftAssignment).filter(ShiftAssignment.shift_id != "").all():
            em = (a.employee_email or "").lower()
            if a.shift_id in presets and (scope is None or em in scope):
                usual[em] = a.shift_id

    avail = _availability(db, emails) if can_write else {}
    if can_write:
        # Warnings are the scheduler's: staff never see drafts to warn about.
        by_person, off_by = {}, {}
        for s in scheduled:
            if s["email"]:
                by_person.setdefault(s["email"], []).append(s)
        # The day BEFORE the range too (Oct 2, B2-18): an overnight shift on
        # Sunday runs into Monday, and the dialog (check_scheduled) already
        # saw it while the grid did not.
        try:
            eve = (datetime.strptime(start[:10], "%Y-%m-%d").date() - timedelta(days=1)).isoformat()
        except ValueError:
            eve = ""
        if eve and emails:
            for r in (db.query(ScheduledShift)
                      .filter(ScheduledShift.work_date == eve, ScheduledShift.employee_email.in_(emails)).all()):
                em = (r.employee_email or "").lower()
                if em in by_person:
                    by_person[em].append(_sched_dict(r, presets, effective=True, team_tz=zone_of(em)))
        for t in timeoff:
            off_by.setdefault((t["email"] or "").lower(), []).append(t)
        for s in scheduled:
            if s["email"] and not s["pendingDelete"]:
                s["conflicts"] = _shift_conflicts(s, by_person[s["email"]], off_by.get(s["email"], []),
                                                  holidays.get(s["email"], {}), avail.get(s["email"]))
        # Schedule rules (Phase 2, shift_rules.py): rest, days in a row,
        # daily / weekly overtime, the week cap - AFTER the conflict
        # sentences, so the dot shows both and a reader can tell them apart.
        import shift_rules
        # The People rows and each person's own weekly cap are already in
        # hand (all_people, avail's "prefs" row): the rules read neither
        # again (12/29/2026, the planner review).
        own_caps = {em: int(p.get("maxHoursWeek") or 0) for em, rows_ in avail.items() for p in rows_
                    if p.get("kind") == "prefs" and int(p.get("maxHoursWeek") or 0) > 0}
        rules = (shift_rules.rule_warnings(db, list(by_person.keys()), start, end, presets=presets,
                                           people=all_people, caps=own_caps) if by_person else {})
        for s in scheduled:
            if s["email"] and not s["pendingDelete"]:
                s["ruleWarnings"] = rules.get(s["id"], [])
                if s["ruleWarnings"]:
                    s["conflicts"] = list(s.get("conflicts") or []) + s["ruleWarnings"]

    # Day notes: company-wide ones and the teams on screen (Oct 2, B2-15).
    day_notes = [{"date": n.work_date, "groupId": n.group_id or "", "note": n.note}
                 for n in db.query(ScheduleDayNote).filter(ScheduleDayNote.work_date >= start,
                                                           ScheduleDayNote.work_date <= end,
                                                           ScheduleDayNote.group_id.in_([""] + group_ids)).all()
                 if n.note]

    # Weather bands per group and day (Weather Call, Oct 2026) - what the
    # scan last wrote, never a live forecast call from here.
    import weather_watch
    weather = weather_watch.outlook_rows(db, start, end, group_ids)
    # The places a shift may name (the weather follows the jobsite, 10/30/2026),
    # each shift's jobsite by name, and a shift at a jobsite its own sky (the
    # day's chip covers the team's site, as before).
    import jobsites
    cat = jobsites.Catalog(db)
    # Every shift's place in words, the same four fields /my-schedule carries
    # (Sagar, 12/30/2026: the iPhone app's planner shows them). The web block
    # draws the "At ..." line only for a shift that names a jobsite.
    places = jobsites.ShiftPlaces(db, catalog=cat, groups=all_groups)
    for s in scheduled:
        places.add_to(s)
    jobsite_list = cat.options(user) if can_write or any(s.get("jobsite") for s in scheduled) else []
    if any(s.get("jobsite") for s in scheduled):
        site_of = {g.id: g.work_site_id or "" for g in all_groups}
        bands = {(w["groupId"], w["date"], w["place"]): w for w in weather if w.get("place")}
        for s in scheduled:
            if not s.get("jobsite"):
                continue
            p = cat.get(s["jobsite"])
            s["jobsiteName"], s["jobsiteLocated"] = (p.name, p.located) if p is not None else ("", False)
            w = bands.get((s.get("groupId") or "", s["date"], cat.place_of(s["jobsite"], site_of.get(s.get("groupId") or "", ""))))
            if w:
                s["weatherBand"], s["weatherChance"], s["weatherInches"] = w["band"], w["chance"], w["inches"]

    last = _last_publish(db) if can_write else {}
    # Where the unshared changes are, per day (Oct 30 2026): the team line
    # says "32 across all teams (29 next week)" without a second call.
    unshared_by_date: dict = {}
    if can_write:
        for (d,) in _unshared_query(db, user, scope=write_scope).with_entities(ScheduledShift.work_date).all():
            unshared_by_date[d] = unshared_by_date.get(d, 0) + 1
    return {"employees": employees, "shifts": [_shift_dict(s) for s in presets.values()],
            "groups": groups, "scheduled": scheduled, "openShifts": open_shifts,
            "timeoff": timeoff, "holidays": holidays, "weather": weather, "jobsites": jobsite_list,
            "dayNotes": day_notes, "canManage": can_write, "availability": avail,
            "groupScheduler": bool(user.get("_group_scheduler")), "usual": usual,
            # The caller's Shift Planner grant rank when it is all they have
            # (0 for a manager) - the toolbar hides Clear Week / Import below Full.
            "shiftGrant": _shift_rank(user) if _grant_only(user) else 0,
            "me": (user.get("email") or "").lower(),
            "weekStart": cfg.get("weekStart") or "monday", "timeZone": team_tz,
            # Teams "last shared" + the unshared count across the WHOLE
            # schedule, not just these dates (Oct 2, B4-31).
            "lastPublishedAt": (last.get("at") or "") if can_write else "",
            "unsharedCount": sum(unshared_by_date.values()),
            "unsharedByDate": unshared_by_date,
            "offSchedule": off_schedule,
            # Shift settings and groups are company-wide switches
            # (_require_unscoped_team): offered only to those who can save them.
            # write_scope, not scope - every manager now READS everyone.
            "canConfigure": can_write and write_scope is None}


_LAST_PUBLISH_KEY = "shift_last_publish"


def _last_publish(db: Session) -> dict:
    """{at, start, end, by} of the last Publish, from nexus_settings."""
    row = db.query(NexusSetting).filter(NexusSetting.key == _LAST_PUBLISH_KEY).first()
    try:
        v = json.loads(row.value) if row and row.value else {}
    except (TypeError, ValueError):
        return {}
    return v if isinstance(v, dict) else {}


_SCOPE_NOT_READ = object()   # _unshared_query: "work the caller's scope out" (None is a scope: everyone)


def _unshared_query(db: Session, user: dict, d0: str = "", d1: str = "", group_id: str = "", emails=None,
                    scope=_SCOPE_NOT_READ):
    """The rows a publish by this caller would share: drafts, pending edits
    and pending removals - in their write scope, plus the open slots they
    posted or that belong to a team they schedule - optionally inside
    [d0, d1] and narrowed to a team / people.
    Shared by publish, the unshared count and the grid (Oct 2). `scope` is
    the caller's `_visible_emails`, for a caller that already read it (the
    grid, 12/29/2026); left out, it is read here as before."""
    if scope is _SCOPE_NOT_READ:
        scope = _visible_emails(db, user)
    q = (db.query(ScheduledShift)
         .filter((ScheduledShift.published == 0) | (ScheduledShift.pending_delete == 1) |
                 ((ScheduledShift.pending_json.isnot(None)) & (ScheduledShift.pending_json != ""))))
    if d0:
        q = q.filter(ScheduledShift.work_date >= d0)
    if d1:
        q = q.filter(ScheduledShift.work_date <= d1)
    if scope is not None:
        # Their team's shifts, plus the open slots THEY posted (Sep 29) and
        # those of the teams they are named Scheduler on (12/29/2026, the
        # planner review - the same rule as _open_row_mine).
        mine = func.lower(ScheduledShift.created_by) == (user.get("email") or "").lower()
        own_teams = sorted(_my_scheduled_groups(user))
        if own_teams:
            mine = mine | ScheduledShift.group_id.in_(own_teams)
        q = q.filter((ScheduledShift.employee_email.in_(list(scope))) |
                     ((ScheduledShift.employee_email == "") & mine))
    narrow = {e.strip().lower() for e in (emails or []) if e and e.strip()}
    gid = (group_id or "").strip()
    if gid:
        narrow |= {(m.employee_email or "").lower() for m in
                   db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == gid).all()
                   if m.employee_email}
        # A team's publish shares its people's shifts AND its own open slots.
        q = q.filter((ScheduledShift.employee_email.in_(list(narrow))) |
                     ((ScheduledShift.employee_email == "") & (ScheduledShift.group_id == gid)))
    elif narrow:
        # Narrowed publish targets named people only (drops team-wide open slots).
        q = q.filter(ScheduledShift.employee_email.in_(list(narrow)))
    return q


@router.get("/schedule/unshared")
def unshared_changes(start: str = "", end: str = "", group_id: str = "", user: dict = Depends(require_schedule_write),
                     db: Session = Depends(get_db)):
    """How many changes are waiting to be shared - everything, or inside a
    range, optionally one team (Save & Share's "next week too", Oct 30
    2026) - and the dates they span (the Share dialog, Oct 2)."""
    d0 = _parse_day(start, "start date").isoformat() if start else ""
    d1 = _parse_day(end, "end date").isoformat() if end else ""
    rows = _unshared_query(db, user, d0, d1, group_id).with_entities(ScheduledShift.work_date).all()
    dates = sorted(d for (d,) in rows)
    return {"count": len(dates), "firstDate": dates[0] if dates else "", "lastDate": dates[-1] if dates else ""}


@router.get("/schedule/labor")
def schedule_labor(start: str, end: str, user: dict = Depends(require_schedule_write),
                   db: Session = Depends(get_db)):
    """Scheduled labor for the planner's header (Frontline Reach, Neil
    11/02/2026): the hours and cost of the live shifts in [start, end] for
    the people this scheduler manages. Hours are a shift's length less its
    unpaid break (shift_attendance._paid_minutes - the planner's own paidMin
    rule), priced at the person's rate IN EFFECT THAT DAY (_rate_on, the
    payroll history), so a raise mid-week applies from its date. Fixed pay is
    counted in `fixedPayPeople` and adds hours but no cost; a person with no
    rate counts in `peopleWithoutRate`. Published and draft shifts are split
    as well as summed. Cancelled (weather) days, shifts being removed and
    open shifts (nobody to price) are left out. The manager tier never sees
    pay (_pay_hidden): they get hours only, `payHidden: true`. People paid in
    more than one currency: `cost` is null, `currency` '', `costs` per
    currency (a sum across currencies is not a number)."""
    if _grant_only(user):   # the Shift Planner grant never opens labor (11/10/2026)
        raise HTTPException(403, "Scheduled labor is for managers and HR.")
    d0 = _parse_day(start, "start date")
    d1 = _parse_day(end, "end date")
    if d1 < d0:
        raise HTTPException(400, "The end date is before the start date.")
    if (d1 - d0).days > 92:
        raise HTTPException(400, "Three months at most.")
    scope = _visible_emails(db, user)
    pay_hidden = _pay_hidden(db, user)
    people = _active_people(db)
    q = (db.query(ScheduledShift)
         .filter(ScheduledShift.work_date >= d0.isoformat(), ScheduledShift.work_date <= d1.isoformat(),
                 ScheduledShift.employee_email != ""))
    if scope is not None:
        q = q.filter(ScheduledShift.employee_email.in_(list(scope)))
    rows = [r for r in q.all()
            if not (getattr(r, "pending_delete", 0) or 0) and (r.employee_email or "").lower() in people]
    from shift_attendance import _paid_minutes
    hist, current = {}, {}

    def _pay_on(em: str, day: str) -> dict:
        if em not in hist:
            hist[em] = _rate_history(db, em)
            current[em] = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
        return _rate_on(db, em, day, hist=hist[em], rate_row=current[em])

    days: dict = {}
    buckets = {"published": {"min": 0, "cost": 0.0}, "draft": {"min": 0, "cost": 0.0}}
    fixed, no_rate, currencies = set(), set(), {}
    for r in rows:
        mins = _paid_minutes(r)
        if mins <= 0:
            continue
        em = (r.employee_email or "").lower()
        pay = _pay_on(em, r.work_date)
        cost = 0.0
        if (pay.get("payType") or "hourly") == "fixed":
            fixed.add(em)
        elif float(pay.get("hourlyRate") or 0) > 0:
            cost = round(mins / 60.0 * float(pay["hourlyRate"]), 2)
            cur = pay.get("currency") or "USD"
            currencies[cur] = currencies.get(cur, 0.0) + cost
        else:
            no_rate.add(em)
        day = days.setdefault(r.work_date, {"min": 0, "cost": 0.0})
        day["min"] += mins
        day["cost"] += cost
        b = buckets["published" if int(getattr(r, "published", 1) or 0) else "draft"]
        b["min"] += mins
        b["cost"] += cost
    hours = lambda m: round(m / 60.0, 2)   # noqa: E731
    total_min = sum(d["min"] for d in days.values())
    total_cost = round(sum(d["cost"] for d in days.values()), 2)
    # One currency: the total is priced in it. Several: there is no honest
    # single number ($ and Rs do not add), so `cost` is null and `costs` holds
    # each; the planner prints the parts.
    mixed = len(currencies) > 1
    currency = "" if mixed else (next(iter(currencies)) if currencies else "USD")
    if mixed:
        total_cost = None
    out = {
        "start": d0.isoformat(), "end": d1.isoformat(),
        "hours": hours(total_min), "payHidden": pay_hidden,
        "days": [{"day": d, "hours": hours(v["min"]), **({} if pay_hidden else {"cost": round(v["cost"], 2)})}
                 for d, v in sorted(days.items())],
        "published": {"hours": hours(buckets["published"]["min"]), "cost": None if pay_hidden else round(buckets["published"]["cost"], 2)},
        "draft": {"hours": hours(buckets["draft"]["min"]), "cost": None if pay_hidden else round(buckets["draft"]["cost"], 2)},
    }
    if pay_hidden:
        out.update({"cost": None, "currency": currency, "costs": {}, "peopleWithoutRate": None, "fixedPayPeople": None})
    else:
        out.update({"cost": total_cost, "currency": currency,
                    "costs": {k: round(v, 2) for k, v in currencies.items()},
                    "peopleWithoutRate": len(no_rate), "fixedPayPeople": len(fixed)})
    # Weekly labor budget (Neil, 11/02/2026): HR++ ONLY - hr_access is the
    # rule (the company's HR contact, administrators, a Full People grant in
    # scope; the manager tier is never HR). Everyone else gets NEITHER key:
    # the flag and the values are absent, not null, so a payload never says
    # there is a budget to someone who may not see it.
    budget_company = _budget_company(db, user, rows, people)
    import hr_access
    if hr_access.is_hr_for_company(db, user, budget_company):
        from routers.shift_requests import get_settings as _shift_settings
        cfg = _shift_settings(db, budget_company)
        days = (d1 - d0).days + 1
        scale = lambda v: (int(round(int(v) * days / 7.0)) if int(v or 0) > 0 else None)   # noqa: E731
        out["budgetVisible"] = True
        out["budget"] = {"hours": scale(cfg.get("laborBudgetHours", 0)),
                         "amount": scale(cfg.get("laborBudgetAmount", 0)),
                         "currency": currency or "USD"}
    return out


def _budget_company(db: Session, user: dict, rows: list, people: dict) -> str:
    """Whose weekly budget the planner shows: the one company of the people
    scheduled in the range; several companies (or nobody scheduled) = the
    caller's own company (auth.company_of)."""
    companies = set()
    for r in rows:
        p = people.get((r.employee_email or "").lower())
        companies.add((p.company if p is not None else "") or "")
    if len(companies) == 1:
        return next(iter(companies))
    from auth import company_of
    return company_of(user, db)


@router.get("/schedule/check")
def check_scheduled(email: str, date: str, start: str, end: str, exclude_id: str = "", break_min: int = None,
                    user: dict = Depends(require_schedule_write), db: Session = Depends(get_db)):
    """The warnings a shift WOULD have - what the Add/Edit Shift dialog shows
    live as the manager picks a day and times. Looks a day either side, so an
    overnight shift running into the next morning is caught too. Since Phase
    2 the schedule rules (shift_rules.py) are checked for the hypothetical
    shift as well and come after the conflicts in `warnings` (and alone in
    `ruleWarnings`); `break_min` is its unpaid break - the shift being
    edited keeps its own when none is sent."""
    em = (email or "").strip().lower()
    scope = _visible_emails(db, user)
    if not em or (scope is not None and em not in scope):
        return {"warnings": []}
    if not _interval(date, start, end):
        return {"warnings": []}
    d = datetime.strptime(date[:10], "%Y-%m-%d").date()
    lo, hi = (d - timedelta(days=1)).isoformat(), (d + timedelta(days=1)).isoformat()
    presets = {s.id: s for s in db.query(Shift).all()}
    others = [_sched_dict(r, presets, effective=True) for r in
              db.query(ScheduledShift).filter(ScheduledShift.employee_email == em,
                                              ScheduledShift.work_date >= lo, ScheduledShift.work_date <= hi).all()
              if r.id != exclude_id]
    _priv = _TimeoffPrivacy(db, user.get("email"))
    off = [_timeoff_dict(t, _priv) for t in db.query(TimeOffRequest)
           .filter(TimeOffRequest.employee_email == em, TimeOffRequest.status.in_(["approved", "pending"]),
                   TimeOffRequest.start_date <= date[:10], TimeOffRequest.end_date >= date[:10]).all()]
    item = {"id": exclude_id or "", "date": date[:10], "start": start[:5], "end": end[:5]}
    conflicts = _shift_conflicts(item, others, off, _company_holidays_for_employee(db, em, date[:10], date[:10]) or {},
                                 _availability(db, [em]).get(em))
    import shift_rules
    brk = break_min
    if brk is None and exclude_id:
        cur = db.query(ScheduledShift).filter(ScheduledShift.id == exclude_id).first()
        brk = int(getattr(cur, "break_min", 0) or 0) if cur is not None else 0
    # The hypothetical runs on the edited shift's zone, else the person's
    # team zone - the rest rule measures real hours (shift_rules._span).
    cur_row = db.query(ScheduledShift).filter(ScheduledShift.id == exclude_id).first() if exclude_id else None
    import shift_expect
    hypo_tz = (_shift_tz(cur_row, presets.get(cur_row.shift_id), shift_expect.team_tz(db, _company_of(db, em)))
               if cur_row is not None else shift_expect.team_tz(db, _company_of(db, em)))
    hypo = {"id": exclude_id or "new", "email": em, "date": date[:10], "start": start[:5], "end": end[:5],
            "paidMin": max(0, _shift_minutes(start[:5], end[:5]) - _clamp_break(brk or 0)), "tz": hypo_tz}
    rules = shift_rules.rule_warnings(db, [em], date[:10], date[:10], extra=[hypo],
                                      exclude_ids=[exclude_id] if exclude_id else None).get(hypo["id"], [])
    return {"warnings": conflicts + rules, "conflicts": conflicts, "ruleWarnings": rules}


def _visible_shift_groups(db: Session, user: dict, email: str, cfg: dict, manage: bool):
    """(member_of, scheduler_of, group_ids): the shift groups whose people the
    caller sees in My Workday / Team > Shifts. ONE rule for /my-schedule and
    /my-schedule/live, so the schedule and the live status never disagree."""
    member_of = [m.group_id for m in db.query(ShiftGroupMember)
                 .filter(ShiftGroupMember.employee_email == email).all()]
    # Admins can hide teammates' shifts from staff (Sep 29, Teams "see
    # coworkers' schedules"); swaps still work - routers/shift_requests.py
    # hands the swap dialog only the shifts it can target.
    group_ids = list(member_of) if cfg.get("teamSchedules", True) else []
    # A manager also sees the teams they RUN (Shifts module, Sep 29): groups
    # they are named scheduler of, and groups holding anyone in their scope
    # (direct reports; everyone for an unscoped admin). Always shown to
    # them, whatever the staff setting - it is their schedule to run.
    scheduler_of = _scheduled_groups(db, email) if manage else []
    if manage:
        scope = _visible_emails(db, user)
        run = {g.id for g in scheduler_of}
        for m in db.query(ShiftGroupMember).all():
            em = (m.employee_email or "").lower()
            if em and (scope is None or em in scope) and em != email:
                run.add(m.group_id)
        group_ids = list(dict.fromkeys(group_ids + sorted(run)))
    return member_of, scheduler_of, group_ids


_LIVE_STATE = {"in": "working", "break_end": "working", "break_start": "break", "out": "out"}
_LIVE_LABEL = {"working": "Working", "break": "On Break", "out": "Clocked Out"}


@router.get("/my-schedule/live")
def my_schedule_live(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Live clock status of the people in the caller's Group Shifts table
    (Miranda, Oct 21: see at a glance who is on a break). The same people as
    /my-schedule; status words and the punch time only - never a location,
    note or screenshot. Someone with no punch on their current workday is
    absent, and so is anyone exempt from time tracking.

    The live team strip (Homebase lifts, Neil 11/02/2026) adds `late` - the
    members expected to have started by now (shift_expect.expected_starts +
    late_now, the ONE expected-start rule) with no clock-in yet - and
    `counts` {in, break, late, off} over every member listed. A punch whose
    job category classes as leave (_leave_class: Sick / PTO / Personal) is
    NOT a clock-in, exactly as shift_attendance reads it: the person is on
    leave, never In and never Late, so they are not in `people` either."""
    email = (user.get("email") or "").lower()
    from routers.shift_requests import settings_for as _sr_settings_for
    import shift_expect
    cfg = _sr_settings_for(db, email)
    _, _, group_ids = _visible_shift_groups(db, user, email, cfg, can_manage_shifts(user))
    now = datetime.now(timezone.utc)
    people = {}
    late = []
    members = []
    if group_ids:
        import shift_roster
        exempt = time_tracking_exempt_emails(db) | shift_roster.off_emails(db)   # off the schedule: not on the strip
        members = sorted({(m.employee_email or "").lower() for m in db.query(ShiftGroupMember)
                          .filter(ShiftGroupMember.group_id.in_(group_ids)).all()} - exempt - {""})
        last = {}
        last_in = {}
        if members:
            # Two days covers any live shift (16h stale guard) and today's clock-out.
            since = (now - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%S")
            for p in (db.query(TimePunch)
                      .filter(func.lower(TimePunch.employee_email).in_(members),
                              TimePunch.voided == 0, TimePunch.at >= since)
                      .order_by(TimePunch.at.asc()).all()):
                em = (p.employee_email or "").lower()
                last[em] = p   # ascending -> the latest wins
                if p.kind == "in":
                    last_in[em] = p
        on_leave = set()
        for em, p in last.items():
            state = _LIVE_STATE.get(p.kind)
            if not state or _stale_open_shift(p):
                continue
            off = p.tz_offset_min or 0
            if state == "out" and _local_date(p.at, off) != _local_date(now.isoformat(), off):
                continue   # clocked out on an earlier day - nothing live to show
            opened = last_in.get(em)
            if opened is not None and _leave_class(getattr(opened, "category", "") or ""):
                on_leave.add(em)   # a Sick / PTO / Personal punch: on leave, not on the clock
                continue
            # Stored `at` is naive UTC; the Z keeps browsers from reading it as local time.
            at = p.at if p.at.endswith("Z") or "+" in p.at[10:] else p.at + "Z"
            people[em] = {"state": state, "label": _LIVE_LABEL[state], "since": at}
        # Late: no clock-in today and the expected start + grace has passed on
        # the shift's own clock. "Today" is the planner's day - the caller's
        # team zone; a weather-cancelled day or no shift at all is never late.
        candidates = [em for em in members if em not in people and em not in on_leave]
        if candidates:
            team_day = now.astimezone(shift_expect.zone(cfg.get("timeZone") or _DEFAULT_TEAM_TZ)).date()
            expected = shift_expect.expected_starts(db, candidates, team_day)
            late = [em for em in candidates if shift_expect.late_now(team_day, expected.get(em), now)]
            if late:
                # Off today is never Late (Amy Bolanos, 11/23/2026) - the no-show
                # scan's rule: a full day of approved time off excuses any shift;
                # time off or a company holiday excuses the usual hours.
                import shift_attendance
                iso = team_day.isoformat()
                off_all_day = shift_attendance._leave_dates(db, late, iso, iso, full_day=True)
                leave = shift_attendance._leave_dates(db, late, iso, iso)
                holidays = shift_attendance._holiday_dates(db, shift_attendance._people(db, late), iso, iso)
                late = [em for em in late if (em, iso) not in off_all_day
                        and not ((expected.get(em) or {}).get("source") == "preset"
                                 and ((em, iso) in leave or (em, iso) in holidays))]
    n_in = sum(1 for p in people.values() if p["state"] == "working")
    n_break = sum(1 for p in people.values() if p["state"] == "break")
    counts = {"in": n_in, "break": n_break, "late": len(late),
              "off": max(0, len(members) - n_in - n_break - len(late))}
    return {"people": people, "late": late, "counts": counts, "asOf": now.isoformat()}


@router.get("/my-schedule")
def my_schedule(start: str, end: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The signed-in person's own shifts for a date range (My Workday > Shifts,
    Sep 23): their default shift preset, the PUBLISHED shifts placed on them in
    the schedule grid, and their time off and company holidays in the range -
    plus the same for everyone in the shift group(s) they belong to (`teams`).
    Read-only and self-scoped - scheduling itself stays in People > Shifts.

    Every shift here (mine, the team grids', the open ones) also says where it
    is worked - jobsiteName / jobsiteAddress / jobsiteLat / jobsiteLng, the
    team's own site for a shift with no jobsite, '' when nothing is known
    (Sagar, 12/30/2026: the iPhone app shows the place and opens Maps on it).
    `jobsites.ShiftPlaces` reads the places once for the whole call."""
    import jobsites
    places = jobsites.ShiftPlaces(db)
    email = (user.get("email") or "").lower()
    presets = {s.id: s for s in db.query(Shift).all()}
    a = db.query(ShiftAssignment).filter(ShiftAssignment.employee_email == email).first()
    default_shift = _shift_dict(presets[a.shift_id]) if a and a.shift_id in presets else None
    rows = (db.query(ScheduledShift)
            .filter(ScheduledShift.employee_email == email,
                    ScheduledShift.work_date >= start, ScheduledShift.work_date <= end,
                    ScheduledShift.published == 1)
            .order_by(ScheduledShift.work_date, ScheduledShift.start_hhmm).all())
    tq = (db.query(TimeOffRequest)
          .filter(TimeOffRequest.employee_email == email,
                  TimeOffRequest.status.in_(["approved", "pending"]),
                  TimeOffRequest.start_date <= end, TimeOffRequest.end_date >= start))
    timeoff = [{"id": t.id, "startDate": t.start_date, "endDate": t.end_date, "type": t.type, "status": t.status,
                "note": t.note or "", "startTime": getattr(t, "start_time", "") or "",
                "endTime": getattr(t, "end_time", "") or "",
                "allDay": not ((getattr(t, "start_time", "") or "") and (getattr(t, "end_time", "") or ""))}
               for t in tq.all()]

    # The person's team(s) (Neil, Sep 23: "Shifts should show all team shifts
    # based on what team you are on as well as your own"). A team here is the
    # shift group a manager put them in (People > Shifts > Groups) - the same
    # grouping bulk assignment and the BOD/EOD chat already key on - so
    # membership stays a manager's call and nothing new needs defining.
    # Each group carries its members with their default preset, the
    # PUBLISHED shifts placed on them, and their approved time off with the
    # type withheld (a teammate needs to know you are out, not why).
    manage = can_manage_shifts(user)
    from routers.shift_requests import settings_for as _sr_settings_for, _upcoming
    cfg = _sr_settings_for(db, email)   # their own company's settings (Phase 0)
    team_tz = cfg.get("timeZone") or _DEFAULT_TEAM_TZ
    member_of, scheduler_of, group_ids = _visible_shift_groups(db, user, email, cfg, manage)
    # What staff see of a TEAMMATE (Teams "Visibility"): why they are off, and
    # a shift's note, activities and break. A manager always sees both - it is
    # their schedule - and a confidential reason shows to nobody here.
    show_reasons = manage or bool(cfg.get("teamTimeOffReasons"))
    show_details = manage or bool(cfg.get("teamShiftDetails", True))
    teams = []
    if group_ids:
        everyone = [e for e in db.query(NexusEmployee).all() if e.work_email]
        names = {(e.work_email or "").lower(): f"{e.first_name} {e.last_name}".strip() for e in everyone}
        # Profile photos for the team grid, the same ones the manager's
        # schedule shows (Visesh, Sep 30: "there are no people pictures").
        photos = {(e.work_email or "").lower(): getattr(e, "photo_url", "") or "" for e in everyone}
        members_by_group = {}
        import shift_roster
        off_sched = shift_roster.off_emails(db)   # off the schedule: hidden from the team grid
        for m in db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id.in_(group_ids)).all():
            if (m.employee_email or "").lower() not in off_sched:
                members_by_group.setdefault(m.group_id, []).append((m.employee_email or "").lower())
        all_members = sorted({em for ems in members_by_group.values() for em in ems if em})
        defaults = {}
        for asg in db.query(ShiftAssignment).filter(ShiftAssignment.employee_email.in_(all_members)).all():
            if asg.shift_id in presets:
                defaults[(asg.employee_email or "").lower()] = _shift_dict(presets[asg.shift_id])
        placed = {}
        for r in (db.query(ScheduledShift)
                  .filter(ScheduledShift.employee_email.in_(all_members),
                          ScheduledShift.work_date >= start, ScheduledShift.work_date <= end,
                          ScheduledShift.published == 1)
                  .order_by(ScheduledShift.work_date, ScheduledShift.start_hhmm).all()):
            em = (r.employee_email or "").lower()
            sd = places.add_to(_sched_dict(r, presets, team_tz=team_tz))
            if not show_details and em != email:
                sd.update(note="", activities=[], breakMin=0)
            placed.setdefault(em, []).append(sd)
        away = {}
        for t in (db.query(TimeOffRequest)
                  .filter(TimeOffRequest.employee_email.in_(all_members),
                          TimeOffRequest.status == "approved",
                          TimeOffRequest.start_date <= end, TimeOffRequest.end_date >= start).all()):
            em = (t.employee_email or "").lower()
            st, et = getattr(t, "start_time", "") or "", getattr(t, "end_time", "") or ""
            # Part of a day stays part of a day (Oct 2, B3-19): a 2-4 PM
            # appointment used to wipe the teammate's whole day off the grid.
            item = {"startDate": t.start_date, "endDate": t.end_date,
                    "startTime": st, "endTime": et, "allDay": not (st and et)}
            if (show_reasons or em == email) and not _is_confidential(t):
                item.update(type=t.type, note=t.note or "")
            away.setdefault(em, []).append(item)
        member_set = set(member_of)
        # Your own teams first, then the ones you run; each by name.
        for g in sorted(db.query(ShiftGroup).filter(ShiftGroup.id.in_(group_ids)).all(),
                        key=lambda g: (g.id not in member_set, (g.name or "").lower())):
            ems = sorted(set(members_by_group.get(g.id, [])), key=lambda em: (em != email, names.get(em, em)))
            teams.append({"id": g.id, "name": g.name, "isMember": g.id in member_set,
                          # Forms (11/02/2026): a site-scoped form shows on the shift card of this team's site.
                          "workSiteId": g.work_site_id or "",
                          "members": [{"email": em, "name": names.get(em, em), "isMe": em == email,
                                       "photoUrl": photos.get(em, ""),
                                       "shift": defaults.get(em), "scheduled": placed.get(em, []),
                                       "timeoff": away.get(em, [])} for em in ems]})

    day_notes = [{"date": n.work_date, "groupId": n.group_id or "", "note": n.note} for n in db.query(ScheduleDayNote)
                 .filter(ScheduleDayNote.work_date >= start, ScheduleDayNote.work_date <= end,
                         ScheduleDayNote.group_id.in_([""] + list(set(member_of) | set(group_ids)))).order_by(ScheduleDayNote.work_date).all()
                 if n.note]
    # Published OPEN shifts I may ask for, today or later in each shift's own
    # zone (Oct 2, B1-1: any employee could see and ask for any open shift
    # company-wide): the teams I am ON, legacy slots with no team, and -
    # with openShiftsAcrossTeams on (Phase 3b) - the other teams of my
    # company, marked crossTeam. ONE rule, shared with /shift-requests/mine
    # (shift_requests._open_visible), so My Shifts and the request dialog
    # never disagree about what is in the pool.
    open_shifts = []
    if cfg.get("openShifts", True):
        from auth import company_of
        from routers.shift_requests import _open_visible
        lo = max(start[:10], (datetime.now(timezone.utc) - timedelta(hours=12)).date().isoformat())
        all_groups = {g.id: g for g in db.query(ShiftGroup).all()}
        mine_set = set(member_of)
        my_company = company_of(email, db)
        for r in (db.query(ScheduledShift)
                  .filter(ScheduledShift.employee_email == "", ScheduledShift.published == 1,
                          ScheduledShift.pending_delete == 0, ScheduledShift.open_slots >= 1,
                          ScheduledShift.work_date >= lo, ScheduledShift.work_date <= end[:10])
                  .order_by(ScheduledShift.work_date, ScheduledShift.start_hhmm).all()):
            if _open_visible(r, mine_set, cfg, all_groups, my_company) and _upcoming(r, presets, cfg):
                d = places.add_to(_sched_dict(r, presets, team_tz=team_tz))
                gid = getattr(r, "group_id", "") or ""
                g = all_groups.get(gid)
                d["team"] = (g.name or "") if g is not None else ""
                d["crossTeam"] = bool(gid) and gid not in mine_set
                open_shifts.append(d)
    return {"shift": default_shift, "scheduled": [places.add_to(_sched_dict(r, presets, team_tz=team_tz)) for r in rows],
            # A LIST of {date, name, type} - the helper returns {date: {...}},
            # which crashed My Shifts ("object is not iterable") on any week
            # with a company holiday in it (Sep 30).
            "timeoff": timeoff, "holidays": [{"date": d, **h} for d, h in sorted(
                _company_holidays_for_employee(db, email, start, end).items())],
            "teams": teams, "dayNotes": day_notes, "openShifts": open_shifts, "canManage": manage,
            "timeZone": team_tz, "weekStart": cfg.get("weekStart") or "monday",
            "groups": [gid for gid in member_of],
            "schedulerOf": [{"id": g.id, "name": g.name} for g in scheduler_of]}


class ScheduledShiftIn(BaseModel):
    employee_email: str
    work_date: str
    shift_id: Optional[str] = ""
    start_hhmm: Optional[str] = ""
    end_hhmm: Optional[str] = ""
    label: Optional[str] = None        # None = leave as is on an edit ('' on create)
    note: Optional[str] = None
    open_slots: Optional[int] = None   # >=1 with an empty email = an OPEN shift
    break_min: Optional[int] = None    # unpaid break; None = the preset's
    activities: Optional[list] = None  # [{start, end, label, paid}]; None = leave as is
    color: Optional[str] = None        # '#rrggbb', '' = the preset's; None = leave as is
    group_id: Optional[str] = None     # the team; None = the person's first team (an open shift needs one)
    timezone: Optional[str] = None     # IANA zone of the times; None = the preset's / the team's
    jobsite: Optional[str] = None      # where it is worked (jobsites.py); '' = the team's site; None = leave as is


def _scope_reaches(db: Session, user: dict, em: str):
    """The write reach of a schedule change for one person: 403 outside the
    caller's team, else their People row (None when there is none)."""
    scope = _visible_emails(db, user)
    if scope is not None and em not in scope:
        # Names the person only when the caller may already see them on the
        # planner (12/29/2026, the planner review) and always starts "Outside
        # your team" - the Nexus MCP shows it as "Shift 2: Outside your team".
        raise HTTPException(403, _outside_team_words(db, user, email=em))
    return db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em).first()


def _check_person_in_scope(db: Session, user: dict, em: str) -> None:
    """A real email must be an ACTIVE person in People, On the Schedule and
    inside the caller's team; '' (an open shift) passes."""
    if not em:
        return
    emp = _scope_reaches(db, user, em)
    if not emp:
        raise HTTPException(400, "That person is not in the People list.")
    if not _is_active_emp(emp):
        raise HTTPException(400, "That person is not active in People.")
    import shift_roster
    if not shift_roster.on_schedule(emp):
        raise HTTPException(400, "That person is off the schedule. Put them back on the schedule first.")


def _placement_tz(body_tz, preset, team_tz: str) -> str:
    """The zone stamped on a new placement: the one given (checked), else
    the preset's, else the team's."""
    tz = (body_tz or "").strip()
    if tz:
        try:
            ZoneInfo(tz)
        except (ZoneInfoNotFoundError, ValueError):
            raise HTTPException(400, "Pick a time zone from the list.")
        return tz
    return ((preset.timezone or "") if preset is not None else "") or team_tz


@router.post("/schedule")
def create_scheduled(body: ScheduledShiftIn, user: dict = Depends(require_schedule_write),
                     db: Session = Depends(get_db)):
    em = body.employee_email.strip().lower()
    # An empty email is an OPEN shift (an unassigned team slot); a real email must
    # be someone the caller can see.
    _check_person_in_scope(db, user, em)
    day = _parse_day(body.work_date, "date").isoformat()
    slots = int(body.open_slots or 0)
    if not em:
        slots = max(1, slots)   # an open shift needs at least one slot
    gid = _resolve_group(db, body.group_id, em, open_shift=not em)
    if not em:
        require_own_team(db, user, gid)
    preset = db.query(Shift).filter(Shift.id == body.shift_id).first() if body.shift_id else None
    start = (body.start_hhmm or (preset.start_hhmm if preset else "09:00"))[:5]
    end = (body.end_hhmm or (preset.end_hhmm if preset else "17:00"))[:5]
    _check_hhmm(start, end)
    _check_span(start, end)
    acts = _clean_activities(body.activities) if body.activities else []
    color = _clean_color(body.color)
    team_tz = _shift_zones(db, [(em, gid)])(em, gid)
    tz = _placement_tz(body.timezone, preset, team_tz)
    import jobsites
    try:
        jobsite = jobsites.normalize(db, body.jobsite, user)
    except ValueError as e:
        raise HTTPException(400, str(e))
    _lock_shift_day(db, em, day, gid)   # a double submit waits here, then meets the row below (12/29/2026)
    _dup_check(db, em, day, start, end, group_id=gid)   # after every 400: a bad field is reported first
    brk = (_clamp_break(body.break_min) if body.break_min is not None
           else int(getattr(preset, "break_min", 0) or 0) if preset else 0)
    row = ScheduledShift(
        id=str(uuid.uuid4()), employee_email=em, work_date=day,
        shift_id=body.shift_id or "", start_hhmm=start, end_hhmm=end,
        label=(body.label or "")[:80], note=(body.note or "")[:200], open_slots=slots,
        break_min=_break_for(acts, brk),
        activities_json=json.dumps(acts) if acts else "",
        color=color, group_id=gid, timezone=tz, jobsite=jobsite,
        published=0,   # new shifts start as a DRAFT until the manager publishes
        created_by=user["email"], created_at=_now_iso())
    db.add(row)
    shift_log.record(db, "created", row, user["email"], after=shift_log.snapshot(row))
    db.commit()
    return _sched_dict(row, {preset.id: preset} if preset else {}, team_tz=team_tz)


class AssignOpenIn(BaseModel):
    employee_email: str


@router.post("/schedule/{sched_id}/assign")
def assign_open_shift(sched_id: str, body: AssignOpenIn,
                      user: dict = Depends(require_schedule_write), db: Session = Depends(get_db)):
    """Assign an OPEN shift to a person (Teams "Assign open shifts"). Spawns their
    own assigned shift from the open slot and decrements the open count, removing
    the open row once every slot is filled."""
    # The lock order (shift_requests.lock_requests_for_shifts; 12/29/2026,
    # the planner review): the pending requests about this open shift FIRST,
    # then the shift row - the order Approve (shift_requests.decide) takes
    # them in. Assign used to hold the shift and then reach for the requests
    # while an approval held a request and reached for the shift: a deadlock
    # on Postgres. Now the two meet at the requests, and whoever waits reads
    # what the other left - a 404 / 409 here, a 409 there.
    from routers.shift_requests import end_requests_for_assigned_shift, lock_requests_for_shifts, take_open_slot
    asks = lock_requests_for_shifts(db, [sched_id])
    # Row lock (Oct 2, B2-4): two managers assigning the last slot at once
    # both passed the count check. SQLite ignores FOR UPDATE; Postgres
    # serializes them so the second sees 0 slots.
    row = _locked_shift(db, sched_id)
    if not row:
        raise HTTPException(404, "Shift not found")
    if (row.employee_email or "").strip():
        raise HTTPException(400, "That shift is already assigned.")
    em = body.employee_email.strip().lower()
    if not em:
        raise HTTPException(400, "Pick a person to assign this shift to.")
    _check_person_in_scope(db, user, em)
    if not _open_row_mine(row, _visible_emails(db, user), user):
        raise HTTPException(403, "This open shift was posted by another manager for a team you do not schedule.")
    if row.pending_delete:
        # The same answer a move gives (12/29/2026, the planner review): a
        # slot the scheduler already took off the schedule is not handed out.
        raise HTTPException(400, "This shift is being removed - discard that change first.")
    # What the scheduler sees is what is assigned (12/29/2026, the planner
    # review): an open shift carrying an unshared edit handed out its OLD
    # times. `pend` is that edit, {} when none. Two counts from here on:
    # `shared` - the slots staff see and can ask for - and `seen`, what the
    # scheduler sees (the edit's count when there is one).
    pend = _pending(row) if row.published else {}
    start, end = pend.get("start", row.start_hhmm), pend.get("end", row.end_hhmm)
    shared = int(row.open_slots or 0)
    seen = int(pend.get("openSlots", shared) or 0)
    if seen < 1:
        raise HTTPException(409, "That open shift has already been filled.")
    _lock_shift_day(db, em, row.work_date)   # a double submit waits here, then meets the row below (12/29/2026)
    _dup_check(db, em, row.work_date, start, end)
    acts = pend.get("activities", None)
    assigned = ScheduledShift(
        id=str(uuid.uuid4()), employee_email=em, work_date=row.work_date,
        shift_id=pend.get("shiftId", row.shift_id), start_hhmm=start, end_hhmm=end,
        label=pend.get("label", row.label), note=pend.get("note", row.note), open_slots=0,
        break_min=int(pend.get("breakMin", row.break_min) or 0),
        activities_json=(row.activities_json or "") if acts is None else (json.dumps(acts) if acts else ""),
        color=pend.get("color", row.color or "") or "",
        group_id=getattr(row, "group_id", "") or "", timezone=getattr(row, "timezone", "") or "",
        jobsite=getattr(row, "jobsite", "") or "",
        published=0,   # a newly assigned shift is a draft until published
        created_by=user["email"], created_at=_now_iso())
    db.add(assigned)
    was_open = shift_log.snapshot(row)
    # One slot fewer. What STAFF see, and what happens to the people who
    # asked, follows the SHARED count alone; an unshared edit stays an
    # unshared edit (12/29/2026, the planner review - an unshared cut to one
    # slot deleted a shift staff still saw two slots on and declined a
    # request, with nothing shared). With N shared and an edit to M:
    #   M < N, slots left in the edit   the shift stays; both counts drop.
    #   M < N, the edit's last slot     the shift stays shared with N - 1 and
    #                                   is MARKED FOR REMOVAL: Discard brings
    #                                   it back, Share tells the removal.
    #   M > N, a shared slot left       the shift stays; both counts drop.
    #   M > N, the last shared slot     the shift stays for the slots still
    #                                   to be shared, with none for staff
    #                                   (they can ask for nothing until Share).
    #   no edit, or a draft             as always: gone with its last slot.
    # (shift_requests.take_open_slot - an approved claim takes a slot the same way.)
    shared_left, gone = take_open_slot(row)
    shift_log.record(db, "assigned", assigned, user["email"], before=was_open, after=shift_log.snapshot(assigned))
    shift_log.record(db, "assigned", row, user["email"], before=was_open,
                     after=shift_log.snapshot(row, **({"pendingDelete": True} if row.pending_delete else {})))
    # The people who asked for this slot (12/29/2026, the planner review):
    # approving a claim ends the other asks and tells them (shift_requests.
    # decide); a manager assigning by hand left them waiting on a slot that
    # was gone, and the deciders with a request they could only decline.
    # Ended only when the slots STAFF could ask for are used up; `asks` are
    # the rows locked before the shift (the lock order above).
    end_requests_for_assigned_shift(db, row.id, em, user["email"], filled=shared_left <= 0, requests=asks)
    if gone:
        db.delete(row)
    db.commit()
    preset = db.query(Shift).filter(Shift.id == assigned.shift_id).first() if assigned.shift_id else None
    return _sched_dict(assigned, {preset.id: preset} if preset else {}, team_tz=_zone_of_row(db, assigned))


# ── On the Schedule (Neil, 11/03/2026, shift_roster.py) ──────────────────────

class OnScheduleIn(BaseModel):
    email: str
    on: bool


class OnScheduleUndoIn(BaseModel):
    email: str
    shiftIds: List[str] = []


OFF_SCHEDULE_REASON = "Taken off the schedule"


def _on_schedule_target(db: Session, user: dict, email: str):
    """The person whose switch is changing, or 404 / 403. Allowed for whoever
    may schedule them (the reach of adding a shift for them - the schedule
    write scope - without the active / on-schedule test) OR may edit them in
    People (the People editor grant and its company scope, as PATCH
    /hr/employees checks it)."""
    em = (email or "").strip().lower()
    emp = (db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em).first()) if em else None
    if emp is None:
        raise HTTPException(404, "That person is not in the People list.")
    if can_manage_shifts(user):
        try:
            sched_user = require_schedule_write(user, db)   # carries a group scheduler's members
            _scope_reaches(db, sched_user, em)
            return emp
        except HTTPException:
            pass
    if int(user.get("level", 0)) >= _LEVELS["administrator"] or \
            _module_level(user["email"], "hr", db) >= _MODULE_LEVEL_RANK["editor"]:
        from auth import hr_scope
        from routers.hr import _in_scope
        scope = hr_scope(user, db)
        if scope is None or _in_scope(emp, scope):
            return emp
    raise HTTPException(403, "You can't change whether this person is on the schedule.")


def _audit_on_schedule(db: Session, user: dict, emp, on: bool, opened: int) -> None:
    """The person's field-level history, the way People audits a profile
    change (routers/hr.update_employee)."""
    db.add(AuditLog(timestamp=_now_iso(), user_email=user["email"], user_role=str(user.get("role") or ""),
                    action="Changed employee fields", resource_type="employee", resource_id=emp.id,
                    details=json.dumps({"employee": emp.work_email,
                                        "changes": {"on_schedule": ["0" if on else "1", "1" if on else "0"]},
                                        "openedShifts": opened})[:4000]))


@router.put("/schedule/on-schedule")
def set_on_schedule(body: OnScheduleIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Turn a person's On the Schedule switch (Neil, 11/03/2026). Off: their
    shifts from today on (the team's today, shared or not) become open slots
    of the same team in this one transaction, each logged, their Outlook
    events queued for removal. Their team memberships stay. On: the flag only.
    No bells, no emails."""
    import shift_roster
    import shift_calendar
    emp = _on_schedule_target(db, user, body.email)
    em = (emp.work_email or "").lower()
    actor = (user.get("email") or "").lower()
    was_on = shift_roster.is_switched_on(emp)
    if body.on:
        emp.on_schedule = 1
        emp.updated_at = _now_iso()
        if not was_on:
            _audit_on_schedule(db, user, emp, True, 0)
        db.commit()
        return {"email": em, "on": True}
    from routers.shift_requests import settings_for as _sr_settings_for
    import shift_expect
    tz = _sr_settings_for(db, em).get("timeZone") or _DEFAULT_TEAM_TZ
    today = datetime.now(timezone.utc).astimezone(shift_expect.zone(tz)).date().isoformat()
    rows = (db.query(ScheduledShift)
            .filter(func.lower(ScheduledShift.employee_email) == em, ScheduledShift.work_date >= today)
            .order_by(ScheduledShift.work_date, ScheduledShift.start_hhmm).with_for_update().all())
    opened = []
    for r in rows:
        before = shift_log.snapshot(r)
        # An unshared edit was the old owner's - it must not publish onto the slot.
        r.employee_email, r.open_slots, r.pending_json = "", 1, ""
        r.created_by = actor   # the slot is the scheduler's who opened it (_open_row_mine)
        shift_log.record(db, "released", {"id": r.id, "email": em, "date": r.work_date}, actor,
                         before=before, after=shift_log.snapshot(r), reason=OFF_SCHEDULE_REASON)
        opened.append(r.id)
    if opened:
        shift_calendar.enqueue(db, opened)   # the old owner's Outlook events come off
    emp.on_schedule = 0
    emp.updated_at = _now_iso()
    if was_on or opened:
        _audit_on_schedule(db, user, emp, False, len(opened))
    db.commit()
    return {"email": em, "on": False, "openedShiftIds": opened, "openedCount": len(opened)}


@router.post("/schedule/on-schedule/undo")
def undo_off_schedule(body: OnScheduleUndoIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Undo Take Off the Schedule: the person is back On, and each listed
    shift that is STILL an open slot goes back to them. A slot someone has
    since filled, changed into another person's or removed is skipped."""
    import shift_calendar
    emp = _on_schedule_target(db, user, body.email)
    em = (emp.work_email or "").lower()
    actor = (user.get("email") or "").lower()
    import shift_roster
    if not shift_roster.is_switched_on(emp):
        _audit_on_schedule(db, user, emp, True, 0)
    emp.on_schedule = 1
    emp.updated_at = _now_iso()
    ids = list(dict.fromkeys(str(x) for x in (body.shiftIds or []) if x))[:2000]
    rows = (db.query(ScheduledShift).filter(ScheduledShift.id.in_(ids)).with_for_update().all()) if ids else []
    restored = []
    # Each shift handed back is an event: one read of the companies and one
    # insert for the lot (12/29/2026, the planner review - shift_log.bulk).
    with shift_log.bulk(db, rows) as companies:
        for r in rows:
            if (r.employee_email or "").strip() or int(r.open_slots or 0) < 1:
                continue
            before = shift_log.snapshot(r)
            r.employee_email, r.open_slots = em, 0
            shift_log.record(db, "assigned", r, actor, before=before, after=shift_log.snapshot(r),
                             reason="Put back on the schedule", companies=companies)
            restored.append(r.id)
    if restored:
        shift_calendar.enqueue(db, restored)
    db.commit()
    return {"restored": len(restored), "skipped": len(ids) - len(restored), "restoredIds": restored}


class BulkScheduleIn(BaseModel):
    shift_id:   Optional[str] = ""          # preset -> its start/end/name
    start_hhmm: Optional[str] = ""          # override when there's no preset
    end_hhmm:   Optional[str] = ""
    label:      Optional[str] = ""
    note:       Optional[str] = ""
    emails:     List[str] = []              # explicit people
    group_id:   Optional[str] = ""          # OR a shift group -> its members
    start_date: str                         # YYYY-MM-DD (inclusive)
    end_date:   str                         # YYYY-MM-DD (inclusive)
    weekdays:   Optional[List[int]] = None  # 0=Mon..6=Sun; empty/None = every day
    break_min:  Optional[int] = None        # unpaid break; None = the preset's
    skip_timeoff: bool = True               # don't schedule over approved/pending time off
    skip_holidays: bool = True              # leave each person's company holidays empty
    overwrite:  bool = False                # replace an existing shift that day, else skip it


def _holiday_days(db: Session, emails, lo: str, hi: str) -> set:
    """(email, date) pairs a fill or a copy leaves empty: each person's own
    company holidays (their company's calendar, country rule), optional ones
    excepted - the same days the no-show scan and the Workforce Scorecard
    excuse (`shift_attendance._holiday_dates`), so a manager never has to
    clear Thanksgiving by hand after Fill Automatically (Neil, Oct 30 2026)."""
    emails = sorted({(e or "").lower() for e in emails if e})
    if not emails:
        return set()
    import shift_attendance
    people = {(e.work_email or "").lower(): e for e in
              db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email).in_(emails)).all()}
    return set(shift_attendance._holiday_dates(db, people, lo, hi))


@router.post("/schedule/bulk")
def bulk_schedule(body: BulkScheduleIn, user: dict = Depends(require_schedule_write),
                  db: Session = Depends(get_db)):
    """Assign a shift preset to a whole GROUP (or set of people) across a DATE
    RANGE in one action, instead of adding it per person per day (Visesh, Aug 26).
    Applies a preset (or explicit start/end) to every selected person on every
    date in [start_date, end_date] that matches `weekdays`, skipping dates a
    person has time off or a company holiday (unless turned off) and existing
    shifts (unless overwrite). Team-scoped: only people the caller can already
    see are touched."""
    scope = _visible_emails(db, user)
    named = _check_people(db, body.emails, roster=False)   # a named person must be ACTIVE in People (Oct 2)
    emails = set(named)
    gid = (body.group_id or "").strip()
    if gid:
        if not db.query(ShiftGroup.id).filter(ShiftGroup.id == gid).first():
            raise HTTPException(400, "Team not found.")
        emails |= {(m.employee_email or "").lower() for m in
                   db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == gid).all()
                   if m.employee_email}
    if scope is not None:
        emails &= set(scope)          # never schedule outside the caller's team
    import shift_roster
    off_skipped = len(emails & shift_roster.off_emails(db))   # off the schedule (11/03/2026)
    emails &= set(_active_people(db))   # a team's inactive and off-schedule members are skipped
    emails = {e for e in emails if e}
    if not emails:
        if off_skipped:
            raise HTTPException(400, "Everyone selected is off the schedule.")
        raise HTTPException(400, "No people selected (or none in your team).")

    try:
        d0 = datetime.strptime(body.start_date[:10], "%Y-%m-%d").date()
        d1 = datetime.strptime(body.end_date[:10], "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(400, "Invalid date range.")
    if d1 < d0:
        raise HTTPException(400, "End date is before the start date.")
    wd = set(body.weekdays) if body.weekdays else None    # None = all days
    dates = []
    cur = d0
    while cur <= d1:
        if wd is None or cur.weekday() in wd:
            dates.append(cur.strftime("%Y-%m-%d"))
        cur += timedelta(days=1)
    if not dates:
        raise HTTPException(400, "No dates match the chosen days of the week.")
    if len(emails) * len(dates) > 6000:
        raise HTTPException(400, "That's too many at once - narrow the people, dates, or days of week.")

    preset = db.query(Shift).filter(Shift.id == body.shift_id).first() if (body.shift_id or "").strip() else None
    shhmm = (body.start_hhmm or (preset.start_hhmm if preset else "09:00"))[:5]
    ehhmm = (body.end_hhmm or (preset.end_hhmm if preset else "17:00"))[:5]
    label = (body.label or (preset.name if preset else ""))[:80]
    note = (body.note or "")[:200]
    shift_id = body.shift_id or ""
    _check_hhmm(shhmm, ehhmm)
    _check_span(shhmm, ehhmm)
    brk = (_clamp_break(body.break_min) if body.break_min is not None
           else int(getattr(preset, "break_min", 0) or 0) if preset else 0)
    zone_of = _shift_zones(db, [(em, "") for em in emails])   # each person's own company's
    first_group = {} if gid else {em: _first_group_of(db, em) for em in emails}

    # Existing shifts in range (for overwrite / skip) and time off, in one query each.
    existing = {}
    for r in (db.query(ScheduledShift)
              .filter(ScheduledShift.employee_email.in_(emails),
                      ScheduledShift.work_date >= dates[0], ScheduledShift.work_date <= dates[-1]).all()):
        if r.pending_delete:
            continue   # already on its way out - the day counts as free
        existing.setdefault((r.employee_email, r.work_date), []).append(r)
    off = {}
    if body.skip_timeoff:
        for t in (db.query(TimeOffRequest)
                  .filter(TimeOffRequest.employee_email.in_(emails),
                          TimeOffRequest.status == "approved",
                          TimeOffRequest.start_date <= dates[-1], TimeOffRequest.end_date >= dates[0]).all()):
            off.setdefault(t.employee_email, []).append((t.start_date, t.end_date))

    def _is_off(em, ds):
        return any(s <= ds <= e for (s, e) in off.get(em, []))
    holidays = _holiday_days(db, emails, dates[0], dates[-1]) if body.skip_holidays else set()

    created = replaced = skipped = timeoff_skipped = holiday_skipped = 0
    now = _now_iso()
    # The shifts a fill replaces are events ("removed"): their companies are
    # read once and the events go out as one insert (12/29/2026, the planner
    # review - shift_log.bulk).
    replaceable = [r for have in existing.values() for r in have] if body.overwrite else []
    if replaceable:
        # Locked before they are replaced (12/29/2026, the planner review -
        # _locked_now): a shift shared since it was read is marked for
        # removal, not deleted; one that is gone or already on its way out
        # leaves the day free.
        held = {r.id for r in _lock_rows(db, replaceable)}
        replaceable = [r for r in replaceable if r.id in held and not r.pending_delete]
        held = {r.id for r in replaceable}
        existing = {k: kept for k, kept in ((k, [r for r in v if r.id in held]) for k, v in existing.items()) if kept}
    with shift_log.bulk(db, replaceable) as companies:
        for em in sorted(emails):
            for ds in dates:
                if body.skip_timeoff and _is_off(em, ds):
                    timeoff_skipped += 1
                    continue
                if (em, ds) in holidays:
                    holiday_skipped += 1
                    continue
                have = existing.get((em, ds))
                if have:
                    if not body.overwrite:
                        skipped += 1
                        continue
                    for r in have:
                        shift_log.record(db, "removed", r, user["email"], before=shift_log.snapshot(r),
                                         reason="Replaced by a bulk fill", companies=companies)
                        if r.published:
                            # Staff keep seeing it until the replacement is published.
                            r.pending_delete = 1
                        else:
                            db.delete(r)
                    replaced += 1
                new_row = ScheduledShift(id=str(uuid.uuid4()), employee_email=em, work_date=ds,
                                         shift_id=shift_id, start_hhmm=shhmm, end_hhmm=ehhmm,
                                         label=label, note=note, break_min=brk, published=0,
                                         group_id=gid or first_group.get(em, ""),
                                         timezone=_placement_tz(None, preset, zone_of(em)),
                                         created_by=user["email"], created_at=now)
                db.add(new_row)
                shift_log.record(db, "created", new_row, user["email"], after=shift_log.snapshot(new_row),
                                 reason="Bulk fill", companies=companies)
                created += 1
    db.commit()
    return {"created": created, "replaced": replaced, "skipped": skipped,
            "timeoffSkipped": timeoff_skipped, "holidaySkipped": holiday_skipped,
            "offScheduleSkipped": off_skipped,
            "people": len(emails), "dates": len(dates)}


# ── Copy / clear a range (Sep 28, Teams "Copy schedule" / "Clear") ────────────

_COPY_MAX_DAYS = 31      # the range being copied
_COPY_MAX_REPEATS = 8    # how many times in a row it can be laid down
_CLEAR_MAX_DAYS = 62


def _parse_day(v: str, what: str) -> date:
    try:
        return datetime.strptime((v or "")[:10], "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(400, f"Invalid {what}.")


def _range_rows(db: Session, user: dict, d0: str, d1: str, emails: list, group_id: str,
                include_open: bool) -> list:
    """The shifts in [d0, d1] a scheduler may act on: their team only
    (_visible_emails), narrowed to a group / people when asked, open shifts
    only when included and not narrowed (open slots belong to no group - the
    same rule publish uses). Shifts already on their way out are left alone."""
    scope = _visible_emails(db, user)
    narrow = {e.strip().lower() for e in (emails or []) if e and e.strip()}
    if (group_id or "").strip():
        narrow |= {(m.employee_email or "").lower() for m in
                   db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == group_id.strip()).all()
                   if m.employee_email}
    out = []
    for r in (db.query(ScheduledShift)
              .filter(ScheduledShift.work_date >= d0, ScheduledShift.work_date <= d1).all()):
        if r.pending_delete:
            continue
        em = (r.employee_email or "").lower()
        if em:
            if (scope is not None and em not in scope) or (narrow and em not in narrow):
                continue
        elif not include_open or narrow or not _open_row_mine(r, scope, user):
            continue   # open slots: only ones this scheduler may touch (Sep 29)
        out.append(r)
    return out


class CopyScheduleIn(BaseModel):
    source_start: str                       # YYYY-MM-DD, inclusive
    source_end: str
    target_start: str                       # where the copy of source_start lands
    weeks: int = 1                          # copies laid down back to back
    emails: List[str] = []                  # optional: only these people
    group_id: Optional[str] = ""            # optional: only this shift group
    include_open: bool = True
    include_notes: bool = True
    include_activities: bool = True         # Teams "Include shift activities when copying shifts"
    skip_timeoff: bool = True               # don't copy onto approved/pending time off
    skip_holidays: bool = True              # nor onto a person's company holiday
    overwrite: bool = False                 # replace a person's shifts on a target day, else skip it
    include_timeoff: bool = False           # also copy APPROVED time off - as new PENDING requests


# Time-off "types" that are a day off rather than leave to approve: never
# copied forward with a schedule (lowercased).
_DAY_OFF_TYPES = {"off", "holiday", "closed", "requested off", "work from home"}


def _copy_timeoff(db: Session, user: dict, body, s0: date, s1: date, span: int, repeats: int) -> int:
    """Copy approved time off in the source range forward with the shifts
    (Sep 29, Teams "copy time off"). Leave is pay and approval, so a copy is
    never approved by itself: each lands as a PENDING request filed on the
    person's behalf (requested_by = the scheduler), decided in Requests like
    any other. A day the person already has time off on is skipped."""
    scope = _visible_emails(db, user)
    narrow = {e.strip().lower() for e in (body.emails or []) if e and e.strip()}
    if (body.group_id or "").strip():
        narrow |= {(m.employee_email or "").lower() for m in
                   db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == body.group_id.strip()).all()
                   if m.employee_email}
    src = [t for t in db.query(TimeOffRequest)
           .filter(TimeOffRequest.status == "approved", TimeOffRequest.start_date >= s0.isoformat(),
                   TimeOffRequest.start_date <= s1.isoformat()).all()
           if (scope is None or (t.employee_email or "").lower() in scope)
           and (not narrow or (t.employee_email or "").lower() in narrow)
           # Ordinary days off loaded from Teams ("Off", "Holiday"...) are not
           # leave to re-request (Oct 2, B4-36: 554 of 776 rows were those).
           and (t.type or "").strip().lower() not in _DAY_OFF_TYPES]
    if not src:
        return 0
    held = {}
    for t in (db.query(TimeOffRequest)
              .filter(TimeOffRequest.employee_email.in_({t.employee_email for t in src}),
                      TimeOffRequest.status.in_(["approved", "pending"])).all()):
        held.setdefault(t.employee_email, []).append((t.start_date, t.end_date))
    n, now = 0, _now_iso()
    for k in range(repeats):
        offset = timedelta(days=_target_offset(body, s0) + k * span)
        for t in src:
            a = (datetime.strptime(t.start_date, "%Y-%m-%d").date() + offset).isoformat()
            b = (datetime.strptime(t.end_date, "%Y-%m-%d").date() + offset).isoformat()
            if any(x <= b and a <= y for x, y in held.get(t.employee_email, [])):
                continue
            row = TimeOffRequest(id=str(uuid.uuid4()), employee_email=t.employee_email, type=t.type,
                                 start_date=a, end_date=b, start_time=getattr(t, "start_time", "") or "",
                                 end_time=getattr(t, "end_time", "") or "", note=t.note or "",
                                 status="pending", created_at=now, requested_by=user["email"],
                                 confidential=1 if _is_confidential(t) else 0)
            db.flush()                    # the copies before this one hold their hours
            try:
                _check_ca_vacation(db, row)
            except HTTPException:
                continue                  # past their vacation hours: not copied, like an overlap
            db.add(row)
            held.setdefault(t.employee_email, []).append((a, b))
            n += 1
    return n


def _target_offset(body, s0: date) -> int:
    """Days from the source start to the first copy's start."""
    return (_parse_day(body.target_start, "target date") - s0).days


@router.post("/schedule/copy")
def copy_schedule(body: CopyScheduleIn, user: dict = Depends(require_schedule_write),
                  db: Session = Depends(get_db)):
    """Copy a date range of the schedule forward - e.g. this week onto the next
    four - instead of rebuilding it cell by cell (Teams "Copy schedule"). The
    copies are DRAFTS until published, carry their times, preset, label and
    unpaid break (and notes when asked), and follow bulk fill's rules: time
    off and company holidays are skipped unless turned off (last week's
    Thursday never lands on Thanksgiving), and a person's existing shifts on a
    target day are kept unless `overwrite` - in which case a PUBLISHED one is
    only marked for removal, so staff keep it until the copy is published."""
    s0, s1 = _parse_day(body.source_start, "start date"), _parse_day(body.source_end, "end date")
    t0 = _parse_day(body.target_start, "target date")
    if s1 < s0:
        raise HTTPException(400, "End date is before the start date.")
    span = (s1 - s0).days + 1
    if span > _COPY_MAX_DAYS:
        raise HTTPException(400, f"Copy at most {_COPY_MAX_DAYS} days at a time.")
    repeats = int(body.weeks or 1)
    if not 1 <= repeats <= _COPY_MAX_REPEATS:
        raise HTTPException(400, f"Repeat the copy 1 to {_COPY_MAX_REPEATS} times.")
    t_last = t0 + timedelta(days=span * repeats - 1)
    if t0 <= s1 and t_last >= s0:
        raise HTTPException(400, "The copy would land on the dates it copies from - pick another start date.")

    rows = _range_rows(db, user, s0.isoformat(), s1.isoformat(), body.emails, body.group_id, body.include_open)
    if len(rows) * repeats > 6000:
        raise HTTPException(400, "That's too many at once - copy fewer weeks or a smaller group.")
    presets = {p.id: p for p in db.query(Shift).all()}
    sources = [(_sched_dict(r, presets, effective=True), r) for r in rows]   # what the scheduler sees
    active = _active_people(db)
    import shift_roster
    _off = shift_roster.off_emails(db)
    off_skipped = len({src["email"] for src, _ in sources if src["email"] in _off})   # people off the schedule
    sources = [(src, r) for src, r in sources if not src["email"] or src["email"] in active]
    # An open shift is copied only into a team that still has open shifts on (Oct 28).
    open_on = {g.id for g in db.query(ShiftGroup).all() if _open_shifts_on(g)}
    # ... and only with a slot to give (a filled one kept for an unshared edit has none, 12/29/2026).
    sources = [(src, r) for src, r in sources if src["email"] or ((r.group_id or "") in open_on and int(src["openSlots"] or 0) > 0)]
    people = {src["email"] for src, _ in sources if src["email"]}

    lo, hi = t0.isoformat(), t_last.isoformat()
    existing = {}
    for r in (db.query(ScheduledShift)
              .filter(ScheduledShift.work_date >= lo, ScheduledShift.work_date <= hi).all()):
        if r.pending_delete:
            continue
        em = (r.employee_email or "").lower()
        key = (em, r.work_date) if em else ("", r.work_date, r.start_hhmm, r.end_hhmm)
        existing.setdefault(key, []).append(r)
    off = {}
    if body.skip_timeoff and people:
        for t in (db.query(TimeOffRequest)
                  .filter(TimeOffRequest.employee_email.in_(list(people)),
                          TimeOffRequest.status == "approved",
                          TimeOffRequest.start_date <= hi, TimeOffRequest.end_date >= lo).all()):
            off.setdefault((t.employee_email or "").lower(), []).append((t.start_date, t.end_date))
    holidays = _holiday_days(db, people, lo, hi) if body.skip_holidays else set()

    created = replaced = skipped = timeoff_skipped = holiday_skipped = 0
    cleared = set()     # target days already overwritten this run
    now = _now_iso()
    # The shifts a copy replaces are events ("removed"): their companies are
    # read once and the events go out as one insert (12/29/2026, the planner
    # review - shift_log.bulk).
    replaceable = []
    if body.overwrite:
        # Only the days this copy lands on - never every team's shifts in
        # the target dates - locked before they are replaced (12/29/2026, the
        # planner review - _locked_now).
        landing = {(src["email"], (datetime.strptime(src["date"], "%Y-%m-%d").date()
                                   + timedelta(days=(t0 - s0).days + k * span)).isoformat())
                   for k in range(repeats) for src, _ in sources if src["email"]}
        replaceable = [r for key in sorted(landing) for r in existing.get(key, [])]
        if replaceable:
            held = {r.id for r in _lock_rows(db, replaceable)}
            gone = {r.id for r in replaceable if r.id not in held or r.pending_delete}
            replaceable = [r for r in replaceable if r.id not in gone]
            existing = {k: kept for k, kept in ((k, [r for r in v if r.id not in gone]) for k, v in existing.items())
                        if kept}
    with shift_log.bulk(db, replaceable) as companies:
        for k in range(repeats):
            shift_days = (t0 - s0).days + k * span
            for src, row in sources:
                day = (datetime.strptime(src["date"], "%Y-%m-%d").date() + timedelta(days=shift_days)).isoformat()
                em = src["email"]
                if em and body.skip_timeoff and any(a <= day <= b for a, b in off.get(em, [])):
                    timeoff_skipped += 1
                    continue
                if em and (em, day) in holidays:
                    holiday_skipped += 1
                    continue
                key = (em, day) if em else ("", day, src["start"], src["end"])
                have = existing.get(key)
                if have and key not in cleared:
                    if not body.overwrite or not em:
                        skipped += 1       # an identical open slot is never doubled either
                        continue
                    for r in have:
                        shift_log.record(db, "removed", r, user["email"], before=shift_log.snapshot(r),
                                         reason="Replaced by a schedule copy", companies=companies)
                        if r.published:
                            r.pending_delete = 1
                        else:
                            db.delete(r)
                    cleared.add(key)
                    replaced += 1
                new_row = ScheduledShift(
                    id=str(uuid.uuid4()), employee_email=em, work_date=day, shift_id=src["shiftId"],
                    start_hhmm=src["start"], end_hhmm=src["end"], label=src["label"],
                    note=src["note"] if body.include_notes else "",
                    open_slots=int(src["openSlots"] or 0) if not em else 0, break_min=int(src.get("breakMin") or 0),
                    activities_json=(json.dumps(src["activities"])
                                     if src.get("activities") and body.include_activities else ""),
                    color=src.get("ownColor") or "",
                    # A typed shift lands on the type's CURRENT zone: a past week keeps the zone
                    # it ran on, and copying it forward brought a type's old zone back (11/19/2026).
                    group_id=src.get("groupId") or "",
                    timezone=(((presets[src["shiftId"]].timezone or "").strip() if src["shiftId"] in presets else "")
                              or getattr(row, "timezone", "") or ""),
                    jobsite=src.get("jobsite") or "",
                    published=0, created_by=user["email"], created_at=now)
                db.add(new_row)
                shift_log.record(db, "copied", new_row, user["email"], before=shift_log.snapshot(src),
                                 after=shift_log.snapshot(new_row), reason=f"Copied from {_us_day(src['date'])}",
                                 companies=companies)
                created += 1
    timeoff_copied = _copy_timeoff(db, user, body, s0, s1, span, repeats) if body.include_timeoff else 0
    db.commit()
    return {"created": created, "replaced": replaced, "skipped": skipped, "timeoffSkipped": timeoff_skipped,
            "holidaySkipped": holiday_skipped, "timeoffCopied": timeoff_copied, "targetStart": lo, "targetEnd": hi,
            "offScheduleSkipped": off_skipped}


class ClearScheduleIn(BaseModel):
    start_date: str
    end_date: str
    emails: List[str] = []
    group_id: Optional[str] = ""
    include_open: bool = True


@router.post("/schedule/clear")
def clear_schedule(body: ClearScheduleIn, user: dict = Depends(require_schedule_write),
                   db: Session = Depends(get_db)):
    """Remove every shift in a date range at once (Teams "Clear"). Same rule
    as removing one (QA D2): a draft is deleted, a PUBLISHED shift is only
    marked for removal - staff keep it until the next publish, and Discard
    Changes brings it back."""
    require_shift_rank(user, GRANT_FULL)
    d0, d1 = _parse_day(body.start_date, "start date"), _parse_day(body.end_date, "end date")
    if d1 < d0:
        raise HTTPException(400, "End date is before the start date.")
    if (d1 - d0).days + 1 > _CLEAR_MAX_DAYS:
        raise HTTPException(400, f"Clear at most {_CLEAR_MAX_DAYS} days at a time.")
    removed = pending = 0
    rows = _range_rows(db, user, d0.isoformat(), d1.isoformat(), body.emails, body.group_id, body.include_open)
    # Locked before they are cleared (12/29/2026, the planner review -
    # _locked_now): a draft a Share published since it was read is marked
    # for removal, never deleted outright; one already on its way out is
    # left alone, as _range_rows leaves it.
    rows = [r for r in _lock_rows(db, rows) if not r.pending_delete]
    # Every cleared shift is an event: one read of the companies and one
    # insert for the lot (12/29/2026, the planner review - shift_log.bulk).
    with shift_log.bulk(db, rows) as companies:
        for r in rows:
            shift_log.record(db, "cleared", r, user["email"], before=shift_log.snapshot(r), companies=companies)
            if r.published:
                r.pending_delete = 1
                pending += 1
            else:
                db.delete(r)
                removed += 1
    db.commit()
    return {"removed": removed, "pending": pending}


class MoveIn(BaseModel):
    employee_email: str = ""      # '' only for an open shift (it stays in the Open shifts row)
    work_date: str
    duplicate: bool = False       # True = copy: leave the original where it is


@router.post("/schedule/{sched_id}/move")
def move_scheduled(sched_id: str, body: MoveIn, user: dict = Depends(require_schedule_write),
                   db: Session = Depends(get_db)):
    """Drag and drop on the grid (Sep 29, Teams parity). The shift - as the
    scheduler sees it, pending edits included - lands at the target as a
    DRAFT; a move then removes the original by the usual rule (QA D2): a draft
    is deleted, a published shift is marked for removal, so staff keep it until
    the manager publishes. `duplicate` leaves the original alone (Ctrl-drag)."""
    # Row lock (12/29/2026, the planner review): Share locks the rows it is
    # about to publish; a move read its row with no lock and could change a
    # shift in the middle of a share. Now it waits, then sees what was shared.
    row = _locked_shift(db, sched_id)
    if not row:
        raise HTTPException(404, "Shift not found")
    scope = _visible_emails(db, user)
    if not _row_in_scope(row, scope, user):
        # The same ownership rule as edit / delete / discard (Oct 2, B2-11):
        # another manager's open slot is not yours to move.
        raise HTTPException(403, _outside_team_words(db, user, row))
    if row.pending_delete:
        raise HTTPException(400, "This shift is being removed - discard that change first.")
    src_em = (row.employee_email or "").lower()
    target = (body.employee_email or "").strip().lower()
    if not src_em and target:
        # A person's shift CAN become open (Teams "Move to open shifts");
        # an open one goes to a person through Assign, which keeps its slots.
        raise HTTPException(400, "Open shifts move between days in the Open shifts row; assign one to give it to a person.")
    if target != src_em:
        _check_person_in_scope(db, user, target)
    day = _parse_day(body.work_date, "date").isoformat()
    if not body.duplicate and target == src_em and day == row.work_date:
        presets = {row.shift_id: db.query(Shift).filter(Shift.id == row.shift_id).first()} if row.shift_id else {}
        return {"shift": _sched_dict(row, {k: v for k, v in presets.items() if v}, effective=True,
                                     team_tz=_zone_of_row(db, row)),
                "moved": False}
    presets = {p.id: p for p in db.query(Shift).all()}
    eff = _sched_dict(row, presets, effective=True)
    gid = eff.get("groupId") or ""
    if not target and not gid:
        gid = _first_group_of(db, src_em)   # a shift moved to Open needs a team
        if not gid:
            raise HTTPException(400, "Pick a team for the open shift.")
    if not target:
        _require_open_shifts(db, gid)
    _lock_shift_day(db, target, day, gid)   # a double submit waits here, then meets the row below (12/29/2026)
    _dup_check(db, target, day, eff["start"], eff["end"], exclude_id=row.id if not body.duplicate else "",
               group_id=gid)
    slots = max(1, int(eff["openSlots"] or 0)) if not target else 0
    # Moved away and back (12/29/2026, the planner review): the shift that
    # lands here is the one already waiting to be removed from this very
    # day, so that one is KEPT - never a second draft beside it, which told
    # the person "removed" and "added" for a shift that never changed.
    back = _moved_back_onto(db, row, eff, target, day, gid, slots, presets, scope, user)
    if back is not None:
        new, was_removing = back, shift_log.snapshot(back, pendingDelete=True)
        back.pending_delete = 0
        new_snap = shift_log.snapshot(_sched_dict(back, presets, effective=True))
        # A copy dropped onto it keeps it too - logged as the edit it is
        # (update_scheduled's own "Kept after all").
        shift_log.record(db, "edited" if body.duplicate else "moved", back, user["email"], before=was_removing,
                         after=new_snap, reason="Kept after all" if body.duplicate else "Moved back - kept after all")
        import shift_calendar
        shift_calendar.enqueue(db, [back.id])   # still on the schedule: the Outlook event follows (as Discard does)
    else:
        new = ScheduledShift(
            id=str(uuid.uuid4()), employee_email=target, work_date=day, shift_id=eff["shiftId"],
            start_hhmm=eff["start"], end_hhmm=eff["end"], label=eff["label"], note=eff["note"],
            open_slots=slots, break_min=int(eff["breakMin"] or 0),
            activities_json=json.dumps(eff["activities"]) if eff["activities"] else "",
            color=eff.get("ownColor") or "", group_id=gid, timezone=getattr(row, "timezone", "") or "",
            jobsite=getattr(row, "jobsite", "") or "",
            published=0, created_by=user["email"], created_at=_now_iso())
        db.add(new)
        new_snap = shift_log.snapshot(new)
    pending_removal = False
    src_snap = shift_log.snapshot(eff)
    if not body.duplicate:
        if back is None:
            shift_log.record(db, "moved", new, user["email"], before=src_snap, after=new_snap)
        shift_log.record(db, "moved", row, user["email"], before=src_snap, after=new_snap)
        if row.published:
            row.pending_delete, pending_removal = 1, True
        else:
            db.delete(row)
    elif back is None:
        shift_log.record(db, "copied", new, user["email"], before=src_snap, after=new_snap,
                         reason=f"Duplicated from {_us_day(eff['date'])}")
    db.commit()
    return {"shift": _sched_dict(new, presets, effective=True, team_tz=_zone_of_row(db, new)), "moved": not body.duplicate,
            "sourcePending": pending_removal}


def _edit_values(d: dict, slots: int = None) -> dict:
    """The part of a `_sched_dict` an unshared edit holds (`pending_json`'s
    own keys, as update_scheduled writes them)."""
    return {"shiftId": d.get("shiftId") or "", "start": d.get("start") or "", "end": d.get("end") or "",
            "label": d.get("label") or "", "note": d.get("note") or "",
            "openSlots": int(d.get("openSlots") or 0) if slots is None else int(slots),
            "breakMin": int(d.get("breakMin") or 0), "activities": d.get("activities") or [],
            "color": d.get("ownColor") or ""}


def _weather_touched(row) -> bool:
    """A weather call changed this shift (cancelled, delayed, shortened,
    moved, kept) or left its saved originals on it (Weather Call, Oct 2026)."""
    return any((getattr(row, f, "") or "") for f in
               ("weather_status", "weather_decision_id", "original_start_hhmm", "original_end_hhmm",
                "original_label", "original_work_date"))


def _moved_back_onto(db: Session, row, eff: dict, target: str, day: str, gid: str, slots: int, presets: dict,
                     scope, user: dict):
    """The SHARED shift this move lands back on, or None (12/29/2026, the
    planner review). Dragging a shared shift to another day marks it for
    removal and leaves a draft there; dragging that draft home used to add
    a second draft beside the shift still waiting to go - one unshared
    change became two, and Share told the person "removed" and "added".

    What makes it the same shift, field by field:

      MUST MATCH - a shared shift cannot hold a pending value for these, so
      a difference could only be applied to what staff see at once, or lost:
        person, day     whose shift it is and when; an open one is its team's.
        team            `group_id` changes in place on a shared shift.
        time zone       likewise - and it decides WHEN the shift really is.
        jobsite         likewise - where the person is to turn up.
        start and end   as shared, OR as its own unshared edit has them. A
                        shift dropped here at other times is another shift
                        (the brief for this fix); it lands as a draft.
      NEVER A TWIN:
        weather         a row a weather call touched (`weather_status`, or
                        any saved `original_*` value) - or a shift that was
                        itself touched and is being moved. Keeping it would
                        keep the call's outcome: a live shift dropped on a
                        day CANCELLED for weather stayed cancelled, unpaid,
                        with nothing left to share (review, 12/29/2026).
        not shared, or not waiting to be removed.
      CARRIED, NOT COMPARED - an unshared edit holds exactly these
      (`pending_json`), so a difference comes back as the edit it is, the
      same as if the shift had been changed in place, and staff see nothing
      until Share:
        break, label, note, activities, color, shift type, open slots.

    A shift that is locked by a share or an edit in flight is left alone -
    the move then lands as a draft, as it always did."""
    if _weather_touched(row):
        return None
    q = (db.query(ScheduledShift)
         .filter(func.lower(ScheduledShift.employee_email) == target, ScheduledShift.work_date == day,
                 ScheduledShift.published == 1, ScheduledShift.pending_delete == 1,
                 ScheduledShift.group_id == gid, ScheduledShift.id != row.id)
         .order_by(ScheduledShift.created_at, ScheduledShift.id).populate_existing().with_for_update(skip_locked=True))
    landing = _edit_values(eff, slots)
    for twin in q.all():
        if not _row_in_scope(twin, scope, user) or _weather_touched(twin):
            continue
        if ((getattr(twin, "timezone", "") or "") != (getattr(row, "timezone", "") or "")
                or (getattr(twin, "jobsite", "") or "") != (getattr(row, "jobsite", "") or "")):
            continue
        shared = _edit_values(_sched_dict(twin, presets))
        edited = _edit_values(_sched_dict(twin, presets, effective=True))
        times = (landing["start"], landing["end"])
        if times not in ((shared["start"], shared["end"]), (edited["start"], edited["end"])):
            continue
        if landing == shared:
            twin.pending_json = ""           # exactly what staff see: no change left
        elif landing != edited:
            twin.pending_json = json.dumps(landing)
        return twin
    return None


class DiscardAllIn(BaseModel):
    start_date: str = ""          # "" with include_drafts = no bound
    end_date: str = ""
    group_id: Optional[str] = ""
    emails: List[str] = []
    # Save / Discard (Neil, Oct 28 2026): Discard throws away everything not
    # shared yet - new drafts are deleted too, not only edits and removals.
    include_drafts: bool = False


def _finish_removal(db: Session, row, actor: str, companies=None) -> None:
    """Discard on a leaver's shift (shift_offboard.after_they_left): it comes
    off for good, as a Share would take it, instead of going back on."""
    import shift_calendar
    shift_log.record(db, "removed", row, actor, before=shift_log.snapshot(row), reason="offboarded", companies=companies)
    shift_calendar.enqueue_delete(db, row.id, row.employee_email)
    db.delete(row)


@router.post("/schedule/discard-all")
def discard_all_changes(body: DiscardAllIn, user: dict = Depends(require_schedule_write),
                        db: Session = Depends(get_db)):
    """Undo every unpublished edit and removal on PUBLISHED shifts in a range
    at once (Sep 29, Teams parity) - back to exactly what staff see. New
    drafts are left alone: they are new work, and Clear removes those -
    unless `include_drafts` (the schedule's Discard button and its leave
    prompt), which deletes the caller's unshared drafts as well."""
    if body.include_drafts:
        return _discard_everything(db, user, body)
    d0, d1 = _parse_day(body.start_date, "start date"), _parse_day(body.end_date, "end date")
    if d1 < d0:
        raise HTTPException(400, "End date is before the start date.")
    scope = _visible_emails(db, user)
    narrow = {e.strip().lower() for e in (body.emails or []) if e and e.strip()}
    if (body.group_id or "").strip():
        narrow |= {(m.employee_email or "").lower() for m in
                   db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == body.group_id.strip()).all()
                   if m.employee_email}
    n, restored = 0, []
    mine = []
    for r in (db.query(ScheduledShift)
              .filter(ScheduledShift.work_date >= d0.isoformat(), ScheduledShift.work_date <= d1.isoformat(),
                      ScheduledShift.published == 1,
                      (ScheduledShift.pending_delete == 1) |
                      ((ScheduledShift.pending_json.isnot(None)) & (ScheduledShift.pending_json != ""))).all()):
        em = (r.employee_email or "").lower()
        if em and ((scope is not None and em not in scope) or (narrow and em not in narrow)):
            continue
        if not em and (narrow or not _open_row_mine(r, scope, user)):
            continue
        mine.append(r)
    # Locked before they are put back (12/29/2026, the planner review -
    # _locked_now); a change a Share took in the meantime is no longer here
    # to discard.
    from routers.shift_requests import cancel_requests_for_shifts, lock_requests_for_shifts
    lock_requests_for_shifts(db, [r.id for r in mine if r.pending_delete])   # the lock order, as _locked_to_share
    mine = [r for r in _lock_rows(db, mine) if r.published and (r.pending_delete or _pending(r))]
    import shift_offboard
    gone = shift_offboard.after_they_left(db, mine)
    # Every discarded change is an event: one read of the companies and one
    # insert for the lot (12/29/2026, the planner review - shift_log.bulk).
    with shift_log.bulk(db, mine) as companies:
        for r in mine:
            n += 1
            if r.id in gone:
                _finish_removal(db, r, user["email"], companies)
                continue
            shift_log.record(db, "discarded", r, user["email"],
                             before=shift_log.snapshot({**_pending(r), "date": r.work_date, "email": r.employee_email}
                                                       if not r.pending_delete else r, pendingDelete=bool(r.pending_delete)),
                             after=shift_log.snapshot(r), companies=companies)
            r.pending_json, r.pending_delete = "", 0
            restored.append(r.id)
    cancel_requests_for_shifts(db, list(gone), user["email"])
    import shift_calendar
    shift_calendar.enqueue(db, restored)   # Phase 3a: the Outlook events follow what staff see
    db.commit()
    return {"discarded": n}


def _discard_everything(db: Session, user: dict, body: DiscardAllIn) -> dict:
    """Everything a Share by this caller would send, thrown away instead:
    drafts deleted, edits and removals back to what staff see. Optionally
    inside a range and narrowed to a team / people (same rows as Share)."""
    import shift_calendar
    d0 = _parse_day(body.start_date, "start date").isoformat() if body.start_date else ""
    d1 = _parse_day(body.end_date, "end date").isoformat() if body.end_date else ""
    if d0 and d1 and d1 < d0:
        raise HTTPException(400, "End date is before the start date.")
    n, restored = 0, []
    # The same rows Share locks, locked the same way but without waiting
    # (12/29/2026, the planner review - _locked_now): a Discard never undoes
    # half of a Share in flight.
    from routers.shift_requests import cancel_requests_for_shifts, lock_requests_for_shifts
    query = _unshared_query(db, user, d0, d1, body.group_id or "", body.emails)
    lock_requests_for_shifts(db, [i for (i,) in query.filter(ScheduledShift.pending_delete == 1)
                                  .with_entities(ScheduledShift.id)])   # the lock order, as _locked_to_share
    rows = _locked_now(db, query)
    import shift_offboard
    gone = shift_offboard.after_they_left(db, rows)
    # One read of the companies and one insert of the events for the lot
    # (12/29/2026, the planner review - shift_log.bulk).
    with shift_log.bulk(db, rows) as companies:
        for r in rows:
            if not r.published:
                shift_log.record(db, "removed", r, user["email"], before=shift_log.snapshot(r),
                                 reason="Discarded before sharing", companies=companies)
                shift_calendar.enqueue_delete(db, r.id, r.employee_email)
                db.delete(r)
            elif r.id in gone:
                _finish_removal(db, r, user["email"], companies)
            else:
                shift_log.record(db, "discarded", r, user["email"],
                                 before=shift_log.snapshot({**_pending(r), "date": r.work_date, "email": r.employee_email}
                                                           if not r.pending_delete else r, pendingDelete=bool(r.pending_delete)),
                                 after=shift_log.snapshot(r), companies=companies)
                r.pending_json, r.pending_delete = "", 0
                if _emptied_open_shift(r):   # as discard_scheduled_changes
                    db.delete(r)
                else:
                    restored.append(r.id)
            n += 1
    cancel_requests_for_shifts(db, list(gone), user["email"])
    shift_calendar.enqueue(db, restored)
    db.commit()
    return {"discarded": n}


# ── Availability (Sep 29, Teams parity) ──────────────────────────────────

class AvailDayIn(BaseModel):
    weekday: int                  # 0 = Monday
    kind: str                     # any | unavailable | available (only start-end)
    start: Optional[str] = ""
    end: Optional[str] = ""
    note: Optional[str] = ""


class AvailDateIn(BaseModel):
    date: str                     # YYYY-MM-DD
    kind: str                     # unavailable | available (only start-end)
    start: Optional[str] = ""
    end: Optional[str] = ""
    note: Optional[str] = ""


class AvailPrefsIn(BaseModel):
    preferredHoursWeek: Optional[int] = None   # 0 = not set; informational
    maxHoursWeek: Optional[int] = None         # 0 = not set; a week cap (shift_rules)


class AvailIn(BaseModel):
    # Each part is optional (Phase 3b): a part left out is untouched, so the
    # dates sheet can save without re-sending the week and the other way
    # round. `days: []` still clears the week, as it always has.
    days: Optional[List[AvailDayIn]] = None
    dates: Optional[List[AvailDateIn]] = None   # replaces the rows from today on; past dates are kept
    prefs: Optional[AvailPrefsIn] = None


_AVAIL_HOURS_MAX = 168


def _my_availability_payload(db: Session, em: str) -> dict:
    rows = _availability(db, [em]).get(em, [])
    return {"days": [a for a in rows if "weekday" in a],
            "dates": [a for a in rows if a.get("date")],
            "prefs": _availability_prefs(db, [em]).get(em) or {"preferredHoursWeek": 0, "maxHoursWeek": 0},
            # The line between dated rows that can still change and the past
            # ones kept as a record - today in the COMPANY's shift zone, the
            # same one the save uses, so a browser ahead of (or behind) that
            # zone never treats today's row as past and loses it on save.
            "today": _avail_today(db, em)}


def _avail_today(db: Session, em: str) -> str:
    """Today in the zone the person's shifts run on (their company's shift
    settings), the line between dated rows that can still change and the
    past ones kept as a record."""
    from routers.shift_requests import settings_for as _sr_settings_for
    return _shift_local_now(_sr_settings_for(db, em).get("timeZone") or _DEFAULT_TEAM_TZ).date().isoformat()


@router.get("/availability/mine")
def my_availability(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """{days, dates, prefs}: the weekly pattern, every dated row (past ones
    included, oldest first) and the hours preferences."""
    em = (user.get("email") or "").lower()
    return _my_availability_payload(db, em)


@router.put("/availability/mine")
def save_my_availability(body: AvailIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Replace the caller's weekly availability (`days`: a day left out, or
    `any`, is open all day), their dated availability from today on
    (`dates`: past dates are kept) and their hours preferences (`prefs`).
    A part not sent is left alone. The schedule grid warns a scheduler who
    places a shift outside it - it never blocks them."""
    em = (user.get("email") or "").lower()
    now = _now_iso()
    if body.days is not None:
        clean = {}
        for d in body.days:
            if not 0 <= int(d.weekday) <= 6:
                raise HTTPException(400, "Pick a day of the week.")
            if d.kind == "any":
                clean.pop(d.weekday, None)
                continue
            if d.kind not in ("unavailable", "available"):
                raise HTTPException(400, "Availability is any time, unavailable, or available between two times.")
            st = et = ""
            if d.kind == "available":
                st, et = (d.start or "")[:5], (d.end or "")[:5]
                if not (st and et):
                    raise HTTPException(400, f"Set the times you are available on {_WEEKDAYS[d.weekday]}.")
                _check_hhmm(st, et)
                _check_span(st, et)
            clean[d.weekday] = (d.kind, st, et, (d.note or "").strip()[:120])
        db.query(ShiftAvailability).filter(ShiftAvailability.employee_email == em).delete()
        for wd, (kind, st, et, note) in sorted(clean.items()):
            db.add(ShiftAvailability(id=str(uuid.uuid4()), employee_email=em, weekday=wd, kind=kind,
                                     start_hhmm=st, end_hhmm=et, note=note, updated_at=now))
    if body.dates is not None:
        today = _avail_today(db, em)
        clean = {}
        for d in body.dates:
            day = (d.date or "").strip()[:10]
            try:
                datetime.strptime(day, "%Y-%m-%d")
            except ValueError:
                raise HTTPException(400, "Pick a date.")
            if day < today:
                continue   # the past is a record, never rewritten
            if d.kind == "any":
                clean.pop(day, None)
                continue
            if d.kind not in ("unavailable", "available"):
                raise HTTPException(400, "Availability is any time, unavailable, or available between two times.")
            st = et = ""
            if d.kind == "available":
                st, et = (d.start or "")[:5], (d.end or "")[:5]
                if not (st and et):
                    raise HTTPException(400, f"Set the times you are available on {_us_date(day)}.")
                _check_hhmm(st, et)
                _check_span(st, et)
            clean[day] = (d.kind, st, et, (d.note or "").strip()[:120])
        db.query(ShiftAvailabilityDate).filter(ShiftAvailabilityDate.employee_email == em,
                                               ShiftAvailabilityDate.date >= today).delete(synchronize_session=False)
        for day, (kind, st, et, note) in sorted(clean.items()):
            db.add(ShiftAvailabilityDate(id=str(uuid.uuid4()), employee_email=em, date=day, kind=kind,
                                         start_hhmm=st, end_hhmm=et, note=note, created_at=now))
    if body.prefs is not None:
        p = db.query(ShiftAvailabilityPref).filter(ShiftAvailabilityPref.employee_email == em).first()
        if p is None:
            p = ShiftAvailabilityPref(employee_email=em)
            db.add(p)
        for attr, val in (("preferred_hours_week", body.prefs.preferredHoursWeek),
                          ("max_hours_week", body.prefs.maxHoursWeek)):
            if val is None:
                continue
            try:
                val = int(val)
            except (TypeError, ValueError):
                raise HTTPException(400, "Hours are a whole number.")
            if not 0 <= val <= _AVAIL_HOURS_MAX:
                raise HTTPException(400, f"Hours a week are 0 to {_AVAIL_HOURS_MAX}.")
            setattr(p, attr, val)
        p.updated_at = now
    db.commit()
    return _my_availability_payload(db, em)


# ── Excel import (Sep 29, Teams parity) ──────────────────────────────────

class ImportRowIn(BaseModel):
    row: int = 0                     # the spreadsheet row, for messages
    email: Optional[str] = ""        # '' = an open shift
    date: str = ""                   # YYYY-MM-DD (the client parses the sheet)
    start: Optional[str] = ""        # HH:MM; '' = the shift type's
    end: Optional[str] = ""
    shift: Optional[str] = ""        # a shift type's code or name
    label: Optional[str] = ""
    note: Optional[str] = ""
    break_min: Optional[int] = None
    open_slots: Optional[int] = None
    group: Optional[str] = ""        # a team's name or id (the "Group" column); an open shift needs one


class ImportIn(BaseModel):
    rows: List[ImportRowIn] = []


_IMPORT_MAX = 2000


@router.post("/schedule/import")
def import_schedule(body: ImportIn, user: dict = Depends(require_schedule_write),
                    db: Session = Depends(get_db)):
    """Add shifts from a spreadsheet (the same columns Export writes). Every
    row becomes a DRAFT; a bad row is reported and skipped, never guessed at,
    and a shift already on the schedule (same person, day and times) is not
    added twice - so importing the same file again is harmless."""
    require_shift_rank(user, GRANT_FULL)
    if not body.rows:
        raise HTTPException(400, "The file has no shifts in it.")
    if len(body.rows) > _IMPORT_MAX:
        raise HTTPException(400, f"Import at most {_IMPORT_MAX} shifts at a time.")
    scope = _visible_emails(db, user)
    active = _active_people(db)
    import shift_roster
    off_sched = shift_roster.off_emails(db)
    presets, by_key = {}, {}
    for p in db.query(Shift).all():
        presets[p.id] = p
        for k in (p.code, p.name):
            if (k or "").strip():
                by_key.setdefault(k.strip().lower(), p)
    groups_by_key, group_names, open_on, team_company = {}, {}, set(), {}
    for g in db.query(ShiftGroup).all():
        team_company[g.id] = getattr(g, "company_id", "") or ""
        groups_by_key[g.id] = g.id
        group_names[g.id] = g.name or ""
        if _open_shifts_on(g):
            open_on.add(g.id)
        if (g.name or "").strip():
            groups_by_key.setdefault(g.name.strip().lower(), g.id)
    zone_of = _shift_zones(db, [(r.email, "") for r in body.rows], teams=team_company)
    days = sorted({(r.date or "")[:10] for r in body.rows if r.date})
    have = set()
    if days:
        for r in (db.query(ScheduledShift)
                  .filter(ScheduledShift.work_date >= days[0], ScheduledShift.work_date <= days[-1]).all()):
            if not r.pending_delete:
                have.add(((r.employee_email or "").lower(), r.work_date, r.start_hhmm, r.end_hhmm))
    first_group = {}
    created, errors, now = 0, [], _now_iso()
    for r in body.rows:
        where = f"Row {r.row}" if r.row else "A row"
        try:
            em = (r.email or "").strip().lower()
            if em and em not in active:
                if em in off_sched:
                    raise ValueError(f"{em} is off the schedule.")
                raise ValueError(f"{em} is not in the People list.")
            if em and scope is not None and em not in scope:
                raise ValueError(f"{em} is outside your team.")
            try:
                day = datetime.strptime((r.date or "")[:10], "%Y-%m-%d").date().isoformat()
            except ValueError:
                raise ValueError("the date is missing or not a date.")
            preset = None
            if (r.shift or "").strip():
                preset = by_key.get(r.shift.strip().lower())
                if not preset:
                    raise ValueError(f'there is no shift type called "{r.shift.strip()}".')
            st = _pad_hhmm((r.start or "").strip() or (preset.start_hhmm if preset else ""))
            et = _pad_hhmm((r.end or "").strip() or (preset.end_hhmm if preset else ""))
            if not st or not et:
                raise ValueError("the start or end time is missing.")
            if not (_HHMM_RE.match(st) and _HHMM_RE.match(et)):
                raise ValueError("times must look like 9:00 AM.")
            if st == et:
                raise ValueError("start and end can't be the same time.")
            gid = ""
            if (r.group or "").strip():
                gid = groups_by_key.get(r.group.strip()) or groups_by_key.get(r.group.strip().lower()) or ""
                if not gid:
                    raise ValueError(f'there is no team called "{r.group.strip()}".')
            elif em:
                if em not in first_group:
                    first_group[em] = _first_group_of(db, em)
                gid = first_group[em]
            else:
                raise ValueError("an open shift needs a team (the Group column).")
            if not em and gid not in open_on:
                raise ValueError(f"open shifts are off for {group_names.get(gid) or 'this team'} (Settings > Shifts & Scheduling > Groups).")
            if (em, day, st, et) in have:
                raise ValueError("that shift is already on the schedule.")
        except ValueError as e:
            errors.append(f"{where}: {e}")
            continue
        have.add((em, day, st, et))
        new_row = ScheduledShift(
            id=str(uuid.uuid4()), employee_email=em, work_date=day, shift_id=preset.id if preset else "",
            start_hhmm=st, end_hhmm=et, label=(r.label or "").strip()[:80], note=(r.note or "").strip()[:200],
            open_slots=0 if em else max(1, int(r.open_slots or 1)),
            break_min=(_clamp_break(r.break_min) if r.break_min is not None
                       else int(getattr(preset, "break_min", 0) or 0) if preset else 0),
            group_id=gid, timezone=_placement_tz(None, preset, zone_of(em, gid)),
            published=0, created_by=user["email"], created_at=now)
        db.add(new_row)
        # Every schedule write is in the shift's history (12/29/2026, the
        # planner review: an imported shift had none - "who put this here?"
        # had no answer). "created" is not a Workflows event, so this costs
        # no read of its own; the log rows go out with the shifts.
        shift_log.record(db, "created", new_row, user["email"], after=shift_log.snapshot(new_row),
                         reason="Imported from a spreadsheet")
        created += 1
    db.commit()
    return {"created": created, "errorCount": len(errors), "errors": errors[:50]}


class DayNoteIn(BaseModel):
    work_date: str
    note: str = ""                # '' removes the note
    group_id: Optional[str] = ""  # '' = everyone


@router.put("/schedule/day-note")
def save_day_note(body: DayNoteIn, user: dict = Depends(require_schedule_write), db: Session = Depends(get_db)):
    """A note on one day for the whole team (Sep 29, Teams "day notes").
    Saving an empty note removes it."""
    day = _parse_day(body.work_date, "date").isoformat()
    gid = (body.group_id or "").strip()
    if gid and not db.query(ShiftGroup.id).filter(ShiftGroup.id == gid).first():
        raise HTTPException(400, "Team not found.")
    require_own_team(db, user, gid)
    text = (body.note or "").strip()[:200]
    row = (db.query(ScheduleDayNote)
           .filter(ScheduleDayNote.work_date == day, ScheduleDayNote.group_id == gid).first())
    if not text:
        if row:
            db.delete(row)
            db.commit()
        return {"date": day, "groupId": gid, "note": ""}
    if not row:
        row = ScheduleDayNote(id=str(uuid.uuid4()), work_date=day, group_id=gid)
        db.add(row)
    row.note, row.updated_by, row.updated_at = text, user["email"], _now_iso()
    db.commit()
    return {"date": day, "groupId": gid, "note": text}


@router.patch("/schedule/{sched_id}")
def update_scheduled(sched_id: str, body: ScheduledShiftIn,
                     user: dict = Depends(require_schedule_write), db: Session = Depends(get_db)):
    # Row lock (12/29/2026, the planner review): Share locks the rows it is
    # publishing, and an edit that read its row with no lock could be saved
    # over a share in flight - the edit lost, or the share undone. Now the
    # edit waits for the share and lands on what was shared.
    row = _locked_shift(db, sched_id)
    if not row:
        raise HTTPException(404, "Shift not found")
    scope = _visible_emails(db, user)
    if not _row_in_scope(row, scope, user):
        raise HTTPException(403, _outside_team_words(db, user, row))
    preset = db.query(Shift).filter(Shift.id == body.shift_id).first() if body.shift_id else None
    cur = {"shiftId": row.shift_id, "start": row.start_hhmm, "end": row.end_hhmm,
           "label": row.label, "note": row.note, "openSlots": int(row.open_slots or 0),
           "breakMin": int(row.break_min or 0), "activities": _acts(row), "color": row.color or ""}
    base = {**cur, **_pending(row)}   # edit on top of any change already waiting
    acts = (_clean_activities(body.activities) if body.activities is not None
            else [a for a in base.get("activities") or [] if isinstance(a, dict)])
    new = {
        "shiftId": body.shift_id or "",
        "start": (body.start_hhmm or (preset.start_hhmm if preset else base["start"]))[:5],
        "end": (body.end_hhmm or (preset.end_hhmm if preset else base["end"]))[:5],
        # None = leave as is (Oct 2, B2-17: an omitted label or note was wiped)
        "label": (body.label if body.label is not None else base["label"] or "")[:80],
        "note": (body.note if body.note is not None else base["note"] or "")[:200],
        # editing an open shift's count; an assigned shift keeps 0
        "openSlots": (max(1, int(body.open_slots)) if body.open_slots is not None and not row.employee_email
                      else base["openSlots"]),
        "breakMin": _break_for(acts, _clamp_break(body.break_min) if body.break_min is not None
                               else int(base.get("breakMin") or 0)),
        "activities": acts,
        "color": _clean_color(body.color) if body.color is not None else base.get("color") or "",
    }
    _check_hhmm(new["start"], new["end"])
    _check_span(new["start"], new["end"])
    # The day's lock before the duplicate check, as create / move / assign
    # (12/29/2026, the planner review): two edits, or an edit and a new shift,
    # could both pass the check and leave the same person twice on one day at
    # the same times. An edit never changes the person or the day, so it is
    # ONE key - the one its check reads - taken after the row lock like move
    # and assign; nothing that holds a day's lock ever waits for a row, so
    # the two kinds of lock cannot form a circle.
    _lock_shift_day(db, row.employee_email, row.work_date, getattr(row, "group_id", "") or "")
    _dup_check(db, row.employee_email, row.work_date, new["start"], new["end"], exclude_id=row.id,
               group_id=getattr(row, "group_id", "") or "")
    # The team and the zone are not what staff see - they change in place.
    if body.group_id is not None:
        row.group_id = _resolve_group(db, body.group_id, row.employee_email, open_shift=not row.employee_email)
        if not row.employee_email:
            require_own_team(db, user, row.group_id)
    if body.timezone is not None and (body.timezone or "").strip():
        row.timezone = _placement_tz(body.timezone, None, "")
    jobsite_was = getattr(row, "jobsite", "") or ""
    if body.jobsite is not None:
        import jobsites
        try:
            row.jobsite = jobsites.normalize(db, body.jobsite, None if (body.jobsite or "").strip() == jobsite_was else user)
        except ValueError as e:
            raise HTTPException(400, str(e))
    was_removing = bool(row.pending_delete)
    if row.published:
        # Staff can already see this shift: keep the published version live
        # and hold the edit until Publish (Teams "unshared changes") instead of
        # flipping it back to a draft, which hid it from them (QA D1, Sep 28).
        # Editing a shift that was marked for removal keeps it after all.
        row.pending_json = "" if new == cur else json.dumps(new)
        row.pending_delete = 0
    else:
        row.shift_id, row.start_hhmm, row.end_hhmm = new["shiftId"], new["start"], new["end"]
        row.label, row.note, row.open_slots = new["label"], new["note"], new["openSlots"]
        row.break_min = new["breakMin"]
        row.activities_json = json.dumps(new["activities"]) if new["activities"] else ""
        row.color = new["color"]
    moved = (getattr(row, "jobsite", "") or "") != jobsite_was
    if new != base or was_removing or moved:
        shift_log.record(db, "edited", row, user["email"],
                         before=shift_log.snapshot({**base, "date": row.work_date, "email": row.employee_email}),
                         after=shift_log.snapshot({**new, "date": row.work_date, "email": row.employee_email}),
                         reason="Kept after all" if was_removing else ("Jobsite changed" if moved and new == base else ""))
    db.commit()
    presets = {s.id: s for s in db.query(Shift).filter(Shift.id.in_({row.shift_id, new["shiftId"]} - {""})).all()}
    return _sched_dict(row, presets, effective=True, team_tz=_zone_of_row(db, row))


class JobsiteIn(BaseModel):
    name: str
    address: str = ""
    # From a pasted Google Maps link (11/02/2026): the exact point, never
    # looked up again from the address.
    latitude: Optional[float] = None
    longitude: Optional[float] = None


class JobsiteLinkIn(BaseModel):
    link: str


@router.post("/jobsites/resolve-link")
def resolve_jobsite_link(body: JobsiteLinkIn, user: dict = Depends(require_schedule_write)):
    """'+ New Jobsite' placed from a Google Maps link (11/02/2026): the work
    site reader (routers/hr.py), for whoever may write the schedule."""
    from routers.hr import MapLinkIn, resolve_work_site_link
    return resolve_work_site_link(MapLinkIn(link=body.link), user)


@router.post("/jobsites", status_code=201)
def create_jobsite(body: JobsiteIn, user: dict = Depends(require_schedule_write), db: Session = Depends(get_db)):
    """'+ New Jobsite' in the shift popup (Pranshu, 11/02/2026): a name and an
    address make a Construction project in one step, its address looked up
    for the weather. The same address or name returns the project already
    there instead of a second one. Answers the picker's row for it."""
    # A new Construction project is a manager's call; a Shift Planner Editor /
    # Full picks an existing jobsite (review, 11/10/2026).
    require_shift_rank(user, GRANT_OWNER)
    import jobsites
    try:
        p = jobsites.create_project(db, (user.get("email") or "").lower(), body.name, body.address,
                                    body.latitude, body.longitude, user=user)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.commit()
    key = jobsites.PROJECT + p.id
    return next(o for o in jobsites.Catalog(db).options(user) + [{"id": key, "kind": "project", "name": p.name,
                "where": p.address or "", "located": False, "hint": jobsites.NO_POINT}] if o["id"] == key)


@router.delete("/schedule/{sched_id}")
def delete_scheduled(sched_id: str, user: dict = Depends(require_schedule_write),
                     db: Session = Depends(get_db)):
    """A DRAFT is deleted outright - nobody has seen it. A PUBLISHED shift is
    only marked for removal: staff keep seeing it until the manager publishes,
    and Discard Changes brings it back (QA D2, Sep 28 - it used to vanish from
    the employee's schedule the instant it was clicked)."""
    # Row lock, as update_scheduled (12/29/2026, the planner review).
    row = _locked_shift(db, sched_id)
    if not row:
        return {"ok": True, "pending": False}
    scope = _visible_emails(db, user)
    if not _row_in_scope(row, scope, user):
        raise HTTPException(403, _outside_team_words(db, user, row))
    if not row.pending_delete:
        shift_log.record(db, "removed", row, user["email"], before=shift_log.snapshot(row))
    import shift_calendar
    if row.published:
        row.pending_delete = 1
        # The Outlook event stays until the removal is shared - staff still
        # see the shift (Phase 3a); a re-check keeps the row honest.
        shift_calendar.enqueue(db, [row.id])
        db.commit()
        return {"ok": True, "pending": True}
    shift_calendar.enqueue_delete(db, row.id, row.employee_email)   # a draft never had one; tidy any row
    db.delete(row)
    db.commit()
    return {"ok": True, "pending": False}


@router.post("/schedule/{sched_id}/discard")
def discard_scheduled_changes(sched_id: str, user: dict = Depends(require_schedule_write),
                              db: Session = Depends(get_db)):
    """Drop a published shift's unshared edit and/or pending removal, back to
    what staff see (Teams "Discard changes")."""
    from routers.shift_requests import cancel_requests_for_shifts, lock_requests_for_shifts
    lock_requests_for_shifts(db, [sched_id])   # the lock order: the requests about it, then the shift
    # Row lock, as update_scheduled (12/29/2026, the planner review).
    row = _locked_shift(db, sched_id)
    if not row:
        raise HTTPException(404, "Shift not found")
    scope = _visible_emails(db, user)
    if not _row_in_scope(row, scope, user):
        raise HTTPException(403, _outside_team_words(db, user, row))
    if not row.published:
        raise HTTPException(400, "This shift has never been published - edit or remove it instead.")
    import shift_offboard
    if shift_offboard.after_they_left(db, [row]):
        out = _sched_dict(row, {}, effective=True, team_tz=_zone_of_row(db, row))
        _finish_removal(db, row, user["email"])
        cancel_requests_for_shifts(db, [sched_id], user["email"])
        db.commit()
        return {**out, "gone": True}
    if row.pending_delete or _pending(row):
        shift_log.record(db, "discarded", row, user["email"],
                         before=shift_log.snapshot({**_pending(row), "date": row.work_date, "email": row.employee_email}
                                                   if not row.pending_delete else row, pendingDelete=bool(row.pending_delete)),
                         after=shift_log.snapshot(row))
    row.pending_json, row.pending_delete = "", 0
    import shift_calendar
    if _emptied_open_shift(row):   # its last shared slot was given away while the edit waited: nothing is left of it
        out = _sched_dict(row, {}, effective=True, team_tz=_zone_of_row(db, row))
        db.delete(row)
        db.commit()
        return {**out, "gone": True}
    shift_calendar.enqueue(db, [row.id])   # back to what staff see: the Outlook event follows (Phase 3a)
    db.commit()
    preset = db.query(Shift).filter(Shift.id == row.shift_id).first() if row.shift_id else None
    return _sched_dict(row, {preset.id: preset} if preset else {}, effective=True, team_tz=_zone_of_row(db, row))


class PublishScheduleIn(BaseModel):
    start_date: str                        # YYYY-MM-DD (inclusive)
    end_date: str                          # YYYY-MM-DD (inclusive)
    group_id: Optional[str] = ""           # optional: publish just one group's shifts
    emails: List[str] = []                 # optional: publish just these people's shifts
    notify: str = "changed"                # changed = only people whose shifts changed | team = everyone
                                           # | none = Save Without Sharing (11/04/2026, minor updates)
    reason: Optional[str] = ""             # why share over warnings (Phase 2; required when the review says so)
    confirm_major: bool = False            # notify=none over changes that are not minor ("are you sure?")
    # Share ONLY these rows (12/29/2026, the planner review): the ids a
    # preview showed (`shiftId` on each change of GET /schedule/publish/review).
    # None = everything the range and filters select, as before. A list only
    # narrows: an id the caller could not share anyway is ignored.
    only_ids: Optional[List[str]] = None


@router.post("/schedule/publish")
def publish_schedule(body: PublishScheduleIn, bt: BackgroundTasks, user: dict = Depends(require_schedule_write),
                     db: Session = Depends(get_db)):
    """Publish (share) all DRAFT shifts in a date range so the team can see them -
    the Teams "Share with team" action. Flips unpublished -> published within the
    caller's team scope; team-wide OPEN shifts publish too (unless narrowed to a
    group/people, since open slots belong to no group). Idempotent - re-running
    with nothing left to publish just returns 0."""
    d0, d1 = body.start_date[:10], body.end_date[:10]
    try:
        p0, p1 = datetime.strptime(d0, "%Y-%m-%d").date(), datetime.strptime(d1, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(400, "Invalid date range.")
    if d1 < d0:
        raise HTTPException(400, "End date is before the start date.")
    if (p1 - p0).days + 1 > _PUBLISH_MAX_DAYS:
        raise HTTPException(400, f"Share at most {_PUBLISH_MAX_DAYS} days at a time.")
    scope = _visible_emails(db, user)
    narrow = {e.strip().lower() for e in body.emails if e and e.strip()}
    if (body.group_id or "").strip():
        narrow |= {(m.employee_email or "").lower() for m in
                   db.query(ShiftGroupMember).filter(ShiftGroupMember.group_id == body.group_id.strip()).all()
                   if m.employee_email}
    # Row locks (Oct 2, B2-4): two publishes of the same week used to both
    # count and bell every change. SQLite ignores FOR UPDATE.
    rows = _locked_to_share(db, _unshared_query(db, user, d0, d1, body.group_id, body.emails))
    # Only what was previewed (12/29/2026, the planner review): a preview is
    # read, the manager says yes, and this route reads the unshared rows
    # again - a draft somebody added in between was shared without anyone
    # having seen it. With `only_ids` the share is the rows of that list AND
    # of the query above - the caller's own scope, range and filters, locked
    # as before - so the list can leave rows out and can never bring one in.
    # What it leaves out stays unshared and is counted (`leftUnshared`).
    left_unshared = 0
    if body.only_ids is not None:
        previewed = {str(i) for i in body.only_ids if i}
        left_unshared = sum(1 for r in rows if r.id not in previewed)
        rows = [r for r in rows if r.id in previewed]
    # Rules before publish (Phase 2): the same review the Share dialog
    # showed, on the rows just locked - so what is judged is what is shared,
    # whatever changed since the dialog loaded. Sharing over a warning needs
    # a reason when the company says so; a refusal rolls the locks back.
    reason = (body.reason or "").strip()[:300]
    review = _publish_review(db, user, d0, d1, body.group_id, body.emails, rows=rows)
    if review["reasonRequired"] and not reason:
        raise HTTPException(400, "A reason is needed to share a schedule with warnings.")
    quiet = body.notify == "none"
    if quiet and review["major"] and not body.confirm_major:
        n = len(review["major"])
        raise HTTPException(400, f"{n} of these changes {'is' if n == 1 else 'are'} not minor and should be shared "
                                 "with the team. Share them, or confirm saving without telling anyone.")
    publish_id = str(uuid.uuid4())
    # A quiet save says so on every shift's history row, and whether the
    # manager confirmed it past the minor rule.
    quiet_note = (("Saved without notifying the team (confirmed over major changes)." if review["major"] else
                   "Saved without notifying the team (minor update).") if quiet else "")

    def _why(rid: str) -> str:
        bits = [quiet_note, reason if rid in warned else ""]
        return " ".join(b for b in bits if b)[:300]
    # The reason belongs to the shifts the review warned about (hardening
    # pass, Oct 15): their 'shared' rows carry it and the warning sentences;
    # every other row of the publish carries the publish id only.
    warned: dict = {}
    for w in review["warnings"]:
        if w.get("shiftId"):
            warned.setdefault(w["shiftId"], []).append(w["text"])
    import shift_notify
    from routers.shift_requests import cancel_requests_for_shifts
    added = updated = removed = 0
    changes = []   # what this publish does to each person's schedule, for shift_notify
    touched = []   # shifts edited or removed: pending requests on them are moot
    # One read of the companies and one insert of the events for the whole
    # share (12/29/2026, the planner review: each shift used to cost three
    # statements of its own while every row sat locked - 202 shifts, 738
    # statements). The same events with the same payloads, in the same order.
    with shift_log.bulk(db, rows) as companies:
        for r in rows:
            if r.pending_delete:
                changes.append(shift_notify.change("removed", r, start=r.start_hhmm, end=r.end_hhmm, label=r.label))
                touched.append(r.id)
                shift_log.record(db, "shared", r, user["email"], before=shift_log.snapshot(r),
                                 reason=_why(r.id), publish_id=publish_id, companies=companies)
                db.delete(r)
                removed += 1
                continue
            pend = _pending(r)
            before = shift_log.snapshot(r) if r.published else None
            if pend and r.published:
                was = (r.start_hhmm, r.end_hhmm, r.label)
                r.shift_id, r.start_hhmm, r.end_hhmm = pend["shiftId"], pend["start"], pend["end"]
                r.label, r.note, r.open_slots = pend["label"], pend["note"], int(pend.get("openSlots") or 0)
                r.break_min = int(pend.get("breakMin", r.break_min) or 0)
                acts = pend.get("activities", _acts(r))
                r.activities_json = json.dumps(acts) if acts else ""
                r.color = pend.get("color", r.color or "") or ""
                if getattr(r, "weather_status", "") or "":
                    # A manager who edits and shares a shift a weather call touched
                    # has set it by hand: the weather status and the saved
                    # originals no longer describe it (Weather Call, Oct 2026).
                    r.weather_status, r.weather_decision_id = "", ""
                    r.original_start_hhmm = r.original_end_hhmm = r.original_label = r.original_work_date = ""
                changes.append(shift_notify.change("changed", r, start=r.start_hhmm, end=r.end_hhmm, label=r.label, was=was))
                touched.append(r.id)
                updated += 1
            else:
                changes.append(shift_notify.change("added", r, start=r.start_hhmm, end=r.end_hhmm, label=r.label))
                added += 1
            r.published, r.pending_json = 1, ""
            after = shift_log.snapshot(r, **({"warnings": warned[r.id]} if r.id in warned else {}))
            shift_log.record(db, "shared", r, user["email"], before=before, after=after,
                             reason=_why(r.id), publish_id=publish_id, companies=companies)
    # A swap / offer / open-shift request about a shift that just changed or
    # went away no longer describes the schedule (Oct 2, B2-5).
    cancelled = cancel_requests_for_shifts(db, touched, user["email"]) if touched else 0
    # Shifts Phase 3a: the Outlook events follow what was shared - added and
    # changed shifts re-sync, a shared removal takes the event off
    # (shift_calendar, worked by its loop - no Graph call here) - and the
    # publish itself is a record (shift_confirm.record_publish).
    import shift_calendar
    import shift_confirm
    shift_calendar.enqueue(db, [c["shift_id"] for c in changes if c["kind"] != "removed" and c.get("shift_id")])
    for c in changes:
        if c["kind"] == "removed" and c["email"] and c.get("shift_id"):
            shift_calendar.enqueue_delete(db, c["shift_id"], c["email"])
    if added + updated + removed:
        _remember_publish(db, user["email"], d0, d1, reason=reason, publish_id=publish_id)
        if not quiet:   # a quiet save asks nobody to confirm what nobody was told
            shift_confirm.record_publish(db, publish_id, user["email"], d0, d1, group_id=(body.group_id or "").strip(),
                                         reason=reason, changes=added + updated + removed)
    db.commit()
    if quiet:
        return {"published": added + updated + removed, "added": added, "updated": updated, "edited": updated,
                "removed": removed, "notified": 0, "quiet": True, "requestsCancelled": cancelled,
                "lastPublishedAt": _last_publish(db).get("at") or "", "publishId": publish_id,
                "warnings": len(review["warnings"]), "leftUnshared": left_unshared}
    # Tell the people affected - one bell + one email each (Sep 28, QA item 2),
    # asking them to confirm when their company says so (Phase 3a).
    notified = shift_notify.notify_published(db, changes, user["email"], d0, d1, bt, publish_id=publish_id)
    if body.notify == "team" and (added + updated + removed):
        # ...and, when asked, a short bell to everyone else on the published
        # schedule for these dates (Sep 29, Teams "notify the entire team").
        changed = {c["email"] for c in changes}
        team_q = (db.query(ScheduledShift.employee_email)
                  .filter(ScheduledShift.work_date >= d0, ScheduledShift.work_date <= d1,
                          ScheduledShift.published == 1, ScheduledShift.employee_email != ""))
        team = {(e or "").lower() for (e,) in team_q.all()}
        if scope is not None:
            team &= set(scope)
        if narrow:
            team &= narrow
        notified += shift_notify.notify_team(db, team - changed, user["email"], d0, d1)
    # `published` stays the total so existing callers' "Shared N shifts" holds.
    return {"published": added + updated + removed, "added": added, "updated": updated, "edited": updated,
            "removed": removed, "notified": notified, "requestsCancelled": cancelled,
            "lastPublishedAt": _last_publish(db).get("at") or "", "publishId": publish_id,
            "warnings": len(review["warnings"]),
            # Unshared rows in the range that `only_ids` left out (0 without it).
            "leftUnshared": left_unshared}


_PUBLISH_MAX_DAYS = 92


def _remember_publish(db: Session, by: str, d0: str, d1: str, reason: str = "", publish_id: str = "") -> None:
    """Teams "last shared": {at, start, end, by, reason, publishId} in
    nexus_settings (reason and publishId since Phase 2)."""
    row = db.query(NexusSetting).filter(NexusSetting.key == _LAST_PUBLISH_KEY).first()
    if not row:
        row = NexusSetting(key=_LAST_PUBLISH_KEY)
        db.add(row)
    now = datetime.now(timezone.utc).isoformat()
    row.value = json.dumps({"at": now, "start": d0, "end": d1, "by": (by or "").lower(),
                            "reason": reason or "", "publishId": publish_id or ""})
    row.updated_by, row.updated_at = by or "", now


# ── Payroll timecard (manager-editable, per pay period) ───────────────────────

_WEEK_OT_MIN = 40 * 60   # weekly overtime threshold (federal FLSA + CA weekly)
_DAY_OT_MIN  = 8 * 60    # CA: over 8h/day is overtime
_DAY_DT_MIN  = 12 * 60   # CA: over 12h/day is double-time
_OT_MULT = 1.5
_DT_MULT = 2.0
# A single stint longer than this is treated as a forgotten clock-out, not real
# worked time: the pairing closes the open in-punch as a missing-out (unpaid,
# flagged) instead of bridging it to a far-later out and paying a phantom
# 25h/71h segment (which also inflated CA double-time). 16h is well beyond any
# real shift - CA already forces double-time past 12h - so nothing legitimate
# trips it, while every missed-punch case does. Matches SwipeClock, which shows
# the same as a missing punch rather than paying it.
_MAX_SHIFT_MIN = 16 * 60


def _ot_split(day_minutes: list, rule: str) -> list:
    """Split each day's worked minutes into (regular, ot@1.5x, dt@2x) following
    the employee's overtime law. `day_minutes` is ONE workweek in order (index 0 =
    week start, 7 entries Sun→Sat), 0 for days not worked. Anti-pyramiding: every
    minute is overtime under at most one basis - a minute counted as daily OT is
    never also counted toward the weekly-40 threshold.

    - 'none'    : no US overtime premium (non-US employees; local law handled off-Nexus)
    - 'federal' : FLSA weekly only - hours over 40 in the week at 1.5x (out-of-state US)
    - 'ca'      : California - daily >8h@1.5x / >12h@2x, the 7th CONSECUTIVE worked day
                  (first 8h@1.5x, beyond 8h@2x), plus weekly >40h of straight time @1.5x
    """
    if rule == "none":
        return [(m, 0, 0) for m in day_minutes]

    if rule != "ca":   # federal / default weekly-only
        out, straight = [], 0
        for m in day_minutes:
            r, o = m, 0
            if straight + r > _WEEK_OT_MIN:
                o = min(r, straight + r - _WEEK_OT_MIN); r -= o
            straight += r
            out.append((r, o, 0))
        return out

    # California
    out, consec, straight = [], 0, 0
    for m in day_minutes:
        if m <= 0:
            consec = 0
            out.append((0, 0, 0))
            continue
        consec += 1
        if consec == 7:                                  # 7th consecutive worked day
            out.append((0, min(m, _DAY_OT_MIN), max(0, m - _DAY_OT_MIN)))
            continue
        r = min(m, _DAY_OT_MIN)                           # first 8h - straight time
        o = max(0, min(m, _DAY_DT_MIN) - _DAY_OT_MIN)     # 8–12h @1.5x
        d = max(0, m - _DAY_DT_MIN)                       # >12h @2x
        if straight + r > _WEEK_OT_MIN:                   # weekly 40h: overflow straight → 1.5x
            over = min(r, straight + r - _WEEK_OT_MIN); r -= over; o += over
        straight += r
        out.append((r, o, d))
    return out


def _week_start_str(date_str: str) -> str:
    # SUNDAY of the week - the overtime workweek must be anchored on the same
    # weekday as the (Sunday→Saturday) pay period, or a Sunday that opens a pay
    # period gets a fresh 40h bucket and its overtime is underpaid as regular.
    d = datetime.strptime(date_str, "%Y-%m-%d")
    return (d - timedelta(days=(d.weekday() + 1) % 7)).strftime("%Y-%m-%d")


def _employee_today(db: Session, email: str) -> str:
    """The employee's LOCAL calendar date. Attendance days (`local_date`) are stored
    in the puncher's own timezone, so judging 'has this day elapsed / is it in the
    future' against UTC would mis-deduct a full day at the day/month boundary for any
    non-UTC employee. Derive their offset from their most recent punch (JS
    getTimezoneOffset: local = UTC − offset)."""
    p = (db.query(TimePunch).filter(TimePunch.employee_email == email)
         .order_by(TimePunch.at.desc()).first())
    if p is None:          # never punched: where they work, not UTC - after 4 PM in California UTC is tomorrow
        return datetime.now(ZoneInfo(_employee_tz(db, email))).strftime("%Y-%m-%d")
    return (datetime.now(timezone.utc) - timedelta(minutes=p.tz_offset_min or 0)).strftime("%Y-%m-%d")


def _employee_zone_key(db: Session, email: str) -> str:
    """Which display zone ('india' / 'california') the employee's OWN time sheet
    reads in (Neil, Oct 18 2026): where the employee is, never where the
    viewer's browser is - acting as a California employee from India showed
    AM punches. Their latest punch's offset says where they work (IST is
    -330 in JS getTimezoneOffset terms); no punch yet = their People country."""
    p = (db.query(TimePunch.tz_offset_min).filter(TimePunch.employee_email == email)
         .order_by(TimePunch.at.desc()).first())
    if p is not None and p[0] is not None:
        return "india" if int(p[0]) == -330 else "california"
    emp = (db.query(NexusEmployee.country)
           .filter(func.lower(NexusEmployee.work_email) == email.lower()).first())
    return "india" if emp and (emp[0] or "").strip().upper() in ("IN", "INDIA") else "california"


# The IANA zone of each display zone key (frontend lib/displayTz.js TZ_OPTIONS).
_ZONE_KEY_TZ = {"california": "America/Los_Angeles", "india": "Asia/Kolkata"}


def _employee_tz(db: Session, email: str) -> str:
    """The IANA zone the employee's own Time Sheet reads in (_employee_zone_key),
    for approver screens that must show the employee's clock (Oct 19)."""
    return _ZONE_KEY_TZ.get(_employee_zone_key(db, email), "America/Los_Angeles")


def _employee_tzs(db: Session, emails) -> dict:
    """{email (lowercase): _employee_tz} for a list, in two reads."""
    want = {(e or "").strip().lower() for e in emails} - {""}
    if not want:
        return {"": "America/Los_Angeles"}
    last = (db.query(TimePunch.employee_email.label("em"), func.max(TimePunch.at).label("at"))
            .filter(TimePunch.employee_email.in_(sorted(want))).group_by(TimePunch.employee_email).subquery())
    offs = {em: off for em, off in db.query(TimePunch.employee_email, TimePunch.tz_offset_min)
            .join(last, (TimePunch.employee_email == last.c.em) & (TimePunch.at == last.c.at)).all() if off is not None}
    home = ({(e or "").lower(): (c or "").strip().upper() for e, c in db.query(NexusEmployee.work_email, NexusEmployee.country)
             .filter(func.lower(NexusEmployee.work_email).in_(sorted(want - set(offs)))).all()} if want - set(offs) else {})
    out = {em: _ZONE_KEY_TZ["india" if (int(offs[em]) == -330 if em in offs else home.get(em) in ("IN", "INDIA"))
                            else "california"] for em in want}
    return {"": "America/Los_Angeles", **out}


def _employee_now(db: Session, email: str) -> datetime:
    """The employee's LOCAL wall-clock time (naive), for comparing against a shift
    start time. Same offset source as _employee_today."""
    p = (db.query(TimePunch).filter(TimePunch.employee_email == email)
         .order_by(TimePunch.at.desc()).first())
    off = (p.tz_offset_min or 0) if p else 0
    return datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(minutes=off)


def _shift_start_for(db: Session, email: str, dd: date):
    """(start_hhmm, grace_min, tz) for this employee on this date, or None -
    shift_expect.expected_start, the ONE rule shared with My Team and the
    Workforce Scorecard (Oct 14: there used to be three). Earliest live
    placement for the date (a weather-cancelled day is None, never the
    preset), else the usual-hours preset on its working days; grace from the
    preset, else the Shifts setting defaultGraceMin; zone placement -> preset
    -> team. Drives the live 'Late' status for salaried staff (never pay) and
    the daily briefing's per-team trigger time."""
    import shift_expect
    exp = shift_expect.expected_start(db, email, dd)
    return None if not exp else (exp["start"], exp["grace"], exp["tz"])


def _shift_local_now(tz: str) -> datetime:
    """Current wall-clock time (naive) in the shift's own IANA zone - the
    replacement for guessing an employee's local time from their last punch's
    browser offset. Falls back to America/Los_Angeles for an unset/invalid zone."""
    try:
        zone = ZoneInfo(tz or "America/Los_Angeles")
    except (ZoneInfoNotFoundError, ValueError):
        zone = ZoneInfo("America/Los_Angeles")
    return datetime.now(zone).replace(tzinfo=None)


# ── Bi-weekly pay period (California: Sunday→Saturday × 2 = 14 days) ───────────
# Periods step 14 days from a fixed Sunday anchor, aligned to the company's REAL
# payroll calendar in SwipeClock (site 47239: period 7/26/26–8/8/26, verified
# Jul 27 2026 for the parallel run). The prior anchor (2024-01-07) put every
# Nexus period off by exactly one week from SwipeClock.
_PAYPERIOD_ANCHOR = date(2024, 1, 14)  # a Sunday on SwipeClock's period series
_PAYPERIOD_DAYS = 14


def _pay_period(date_str: str):
    """Return (start_iso, end_iso) of the bi-weekly period containing date_str."""
    d = datetime.strptime(date_str, "%Y-%m-%d").date()
    idx = (d - _PAYPERIOD_ANCHOR).days // _PAYPERIOD_DAYS
    start = _PAYPERIOD_ANCHOR + timedelta(days=idx * _PAYPERIOD_DAYS)
    return start.isoformat(), (start + timedelta(days=_PAYPERIOD_DAYS - 1)).isoformat()


def _month_bounds(date_str: str):
    """Return (first_iso, last_iso) of the CALENDAR month containing date_str.
    Fixed-salary employees are paid by the month, not the bi-weekly period."""
    d = datetime.strptime(date_str, "%Y-%m-%d").date()
    first = d.replace(day=1)
    nxt = date(first.year + (first.month == 12), (first.month % 12) + 1, 1)
    return first.isoformat(), (nxt - timedelta(days=1)).isoformat()


# Salaried people paid BI-WEEKLY (Charmi, 11/06/2026: "you can be on a fixed
# salary and still get paid bi-weekly"): Pay & Benefits' Pay Frequency decides
# the Time Sheet's period - the hourly 14-day period instead of the month.
# Contractors invoice by the month. Every period is bi-weekly for them, not
# only those from 11/01/2026: Charmi pays Valinda's 10/18 - 10/31 period now
# and an October MONTH card was no use for it (11/06/2026). The salary is
# priced from the monthly figure either way, so only the bounds change. What
# stays monthly is a pay period touching a month HR already FINALIZED as a
# month - that month is paid and locked as it was.
BIWEEKLY_SALARY_FROM = "2024-01-14"   # the pay period series' own start


def _salary_biweekly(db: Session, em: str, anchor: str) -> bool:
    p_start, p_end = _pay_period(anchor)
    if p_start < BIWEEKLY_SALARY_FROM:
        return False
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == (em or "").lower()).first()
    if emp is None or (emp.employment_type or "") == "contractor":
        return False
    comp = emp.compensation if isinstance(emp.compensation, dict) else {}
    if not (comp.get("payBasis") == "salary" and comp.get("frequency") == "biweekly"):
        return False
    # A month finalized as a month keeps its monthly card.
    locked = (db.query(TimeApproval.period_start, TimeApproval.period_end)
              .filter(TimeApproval.employee_email == (em or "").lower(),
                      TimeApproval.revoked == 0, TimeApproval.kind == "final",
                      TimeApproval.period_start <= p_end, TimeApproval.period_end >= p_start)
              .all())
    return not any((r.period_start, r.period_end) != (p_start, p_end) for r in locked)


def _fixed_bounds(db: Session, em: str, anchor: str) -> tuple:
    """(start, end) of a salaried person's Time Sheet period holding `anchor`:
    the bi-weekly pay period for a bi-weekly salary, else the calendar month."""
    return _pay_period(anchor) if _salary_biweekly(db, em, anchor) else _month_bounds(anchor)


def _period_of(db: Session, em: str, anchor: str) -> tuple:
    """(start, end) of anyone's Time Sheet period holding `anchor`."""
    return _fixed_bounds(db, em, anchor) if _pay_type(db, em) == "fixed" else _pay_period(anchor)


def _company_holidays_for_employee(db: Session, em: str, start: str, end: str) -> dict:
    """Dates in [start, end] that are a paid holiday for this employee: on their
    employer's (NexusEmployee.company) calendar, and - for a holiday picked from
    public holidays (source="public") - only when the employee's own
    NexusEmployee.country is one of the row's countries. One date+company is a
    SINGLE row even when picked for several countries (Pranshu, Sep 21) - its
    country_code is a comma-separated list ("IN,US"), not a row per country. A
    manually-typed holiday (no country_code) applies to everyone at that company
    regardless of country. This is generic across every company/country/employee,
    not special-cased to any one of them.

    Returns {date: {"name": ..., "type": "mandatory"|"optional"|"half_day"}} -
    both callers (_fixed_card, _compute_timecard) key their pay math off type:
    a full day's pay either way (Pranshu, Sep 22: "work on pay" - a monthly
    employee is paid for the day they work, so a holiday has to explicitly
    grant that day's pay rather than just not deduct it, and an hourly
    employee - paid only for hours actually clocked - needs the same day
    credited outright), except half_day counts as exactly half a day's pay,
    period, not conditioned on how much of the day was actually worked."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == em).first()
    if not emp or not emp.company:
        return {}
    rows = (db.query(HrCompanyHoliday)
            .filter(HrCompanyHoliday.company_id == emp.company,
                    HrCompanyHoliday.date >= start, HrCompanyHoliday.date <= end)
            .all())
    # Two holidays on one date (Christmas 2027 observed 12/24 = Christmas
    # Eve): ONE answer - the stronger type, both names - whichever row was
    # saved last (holiday_policies.merge_day, Oct 29 2026 review).
    import holiday_policies
    country = holiday_policies.person_country(emp, holiday_policies.company_countries(db, [emp.company]).get(emp.company, ""))
    return holiday_policies.holidays_by_date(rows, country)


def _company_holidays_for_many(db: Session, people: dict, start: str, end: str) -> dict:
    """_company_holidays_for_employee for a whole grid: {email: {date: {...}}}
    from ONE read of the holiday calendar, not a pair of queries per person
    (the schedule grid asked once per employee on every load). `people` is
    {email: NexusEmployee}. Same company + country rule."""
    companies = {e.company for e in people.values() if e is not None and e.company}
    if not companies:
        return {}
    by_company = {}
    for r in (db.query(HrCompanyHoliday)
              .filter(HrCompanyHoliday.company_id.in_(list(companies)),
                      HrCompanyHoliday.date >= start, HrCompanyHoliday.date <= end).all()):
        by_company.setdefault(r.company_id, []).append(r)
    import holiday_policies
    home = holiday_policies.company_countries(db, by_company.keys())
    out = {}
    for em, e in people.items():
        rows = by_company.get(e.company) if e is not None and e.company else None
        if not rows:
            continue
        # One answer per date (merge_day), for their own country else the company's.
        h = holiday_policies.holidays_by_date(rows, holiday_policies.person_country(e, home.get(e.company, "")))
        if h:
            out[em] = h
    return out


def _working_days_in_year(year: int) -> int:
    """Calendar days in `year` minus every Saturday and Sunday - 261 in 2026
    (104 weekend days), 262 or 260 in other years. Company holidays stay IN
    the denominator: they are paid days (Charmi, Sep 30)."""
    d0 = date(year, 1, 1)
    n = (date(year + 1, 1, 1) - d0).days
    return sum(1 for i in range(n) if (d0 + timedelta(days=i)).weekday() < 5)


# India weekend policy (Charmi, Sep 30): calculated, never typed per person.
_WEEKEND_MULT = 1.35          # x the daily rate for a weekend day worked
_WEEKEND_FLOOR = {"INR": 500.0}   # minimum per weekend day worked, by currency


def _weekend_pay(daily: float, worked_min: int, full_hours: float, currency: str) -> float:
    """Pay for ONE weekend day worked:
        max(floor, 1.35 x daily x min(hours, full_day_hours) / full_day_hours)
    pro-rated by the hours worked up to a full day, never below the floor
    (Rs 500 when paid in INR, 0 otherwise)."""
    full_hours = float(full_hours or 8) or 8.0
    hours = min(max(0, worked_min) / 60.0, full_hours)
    floor = _WEEKEND_FLOOR.get((currency or "").upper(), 0.0)
    return round(max(floor, _WEEKEND_MULT * daily * hours / full_hours), 2)


SALARIED_FULL_MIN = 4 * 60        # a salaried weekday is a full day from 4 h worked
SALARIED_HALF_MIN = 150           # a half day from 2.5 h; absent below that


def _attendance_bands(full_hours: float) -> tuple:
    """(FULL_MIN, HALF_MIN) in minutes for a FIXED-salary employee's weekday:
    a full day is worked >= 4 h, a half day >= 2.5 h and under that, absent
    below 2.5 h (Neil / Charmi via Sagar, Oct 31 2026 - replaces the Sep 30
    rule of full-day hours minus an hour / 4 h; the Time Sheet no longer
    prints the bands). Only guarded by a shorter full day, so the half band
    never sits above the full one. India contractors never read this: their
    8 h / 4 h credits are india_contractor_pay's. Only people who work in
    India get these bands (Neil, 11/18/2026) - _fixed_card sets them to one
    minute for everyone else."""
    full_min = min(SALARIED_FULL_MIN, max(0, int(round(float(full_hours or 8) * 60))))
    return full_min, min(SALARIED_HALF_MIN, full_min)


def _fixed_card(db: Session, em: str, anchor: str) -> dict:
    """Monthly timecard for a FIXED-salary employee. Reuses _compute_timecard for
    the day/segment grid (so inline edit/add, signatures and worked-minutes are
    identical), then overlays the fixed-pay math on top. Every day is priced
    at the salary in effect THAT day (payroll_rate_history - a raise effective
    10/15 re-prices 10/15 onward only):

        base      = sum over the month's days of (salary_in_effect / days_in_month)
        daily     = salary_in_effect x 12 / working days in that calendar year
                    (days in the year minus Saturdays and Sundays; A4)
        pay       = base
                    - (absent weekdays x daily, half a day for a half day)
                    + sum of weekend pay for weekend days worked, where
                      weekend pay = max(floor, 1.35 x daily x min(h, full) / full),
                      floor = Rs 500 in INR, 0 otherwise (A5)

    Attendance bands (A6): a weekday is a FULL day at worked >= full_day_hours
    minus 60 min, a HALF day from 4 h up to that, ABSENT under 4 h. Weekends
    are never deducted. Future weekdays in the current month don't deduct
    until they've elapsed. No work-week / no hourly OT here. A finalized
    month is pinned to its finalize-time snapshot."""
    biweekly = _salary_biweekly(db, em, anchor)
    m_start, m_end = _pay_period(anchor) if biweekly else _month_bounds(anchor)
    card = _compute_timecard(db, em, m_start, m_end, round_min=0)   # grid + worked minutes + segments; no rounding for salary
    rr = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
    full_hours = float(getattr(rr, "full_day_hours", 8) or 8) if rr else 8.0
    currency = (getattr(rr, "currency", None) or "USD") if rr else "USD"
    _hist = _rate_history(db, em)
    _sal_cache = {}

    def _salary_on(ds: str) -> float:
        if ds not in _sal_cache:
            _sal_cache[ds] = float(_rate_on(db, em, ds, hist=_hist, rate_row=rr)["monthlySalary"])
        return _sal_cache[ds]
    salary = _salary_on(m_end)   # headline: the salary in effect at month end
    # A FINALIZED month is frozen at the salary it was finalized with, so a later
    # raise can't retro-price an already-paid month (mirrors the hourly freeze).
    _fin_snap = _finalized_row(db, em, m_start, m_end)
    _frozen = {}   # finalize-time totals - pin the whole result so it can't re-price
    _icp_frozen = None   # the India Contractor reconciliation a finalized month was priced by
    if _fin_snap and _fin_snap.note:
        try:
            _sn = json.loads(_fin_snap.note)
            if isinstance(_sn, dict) and "monthlySalary" in _sn:
                salary = float(_sn.get("monthlySalary") or 0)
                full_hours = float(_sn.get("fullDayHours") or 8) or 8
                currency = _sn.get("currency") or currency
                _hist = []
                _salary_on = lambda ds, _s=salary: _s   # noqa: E731 - pinned to the snapshot
                if _sn.get("totalPay") is not None:
                    _frozen = {k: _sn.get(k) for k in ("totalPay", "deduction", "weekendBonus",
                               "missedFullDays", "missedHalfDays", "weekendDaysWorked", "missedReasons")}
                # India Contractor policy (Oct 27 2026): a month finalized under
                # it keeps its frozen reconciliation; one finalized without it
                # keeps the old rules, whatever the switch says now.
                if isinstance(_sn.get("indiaPolicy"), dict):
                    _icp_frozen = _sn["indiaPolicy"]
        except Exception:   # noqa: BLE001 - a bad snapshot must not break the card
            pass
    # India Contractor Work Hours and Extra Time Policy (Neil, Oct 27 2026,
    # india_contractor_pay.py / docs/India-Contractor-Pay.md): None = the
    # rules below, exactly as before.
    if _fin_snap:
        _icp = ({"applies": True, "version": _icp_frozen.get("version", ""), "startDate": _icp_frozen.get("startDate", ""),
                 "constants": _icp_frozen.get("constants") or {}} if _icp_frozen is not None else None)
    else:
        _icp = india_contractor_pay.scope(db, em, rr, m_start)

    first = datetime.strptime(m_start, "%Y-%m-%d").date()
    last = datetime.strptime(m_end, "%Y-%m-%d").date()
    days_in_month = (last - first).days + 1
    working_days = _working_days_in_year(first.year)

    def _daily_on(ds: str) -> float:
        return _salary_on(ds) * 12 / working_days if working_days else 0.0
    daily = _daily_on(m_end)
    FULL_MIN, HALF_MIN = _attendance_bands(full_hours)
    # The 4 h / 2.5 h day bands are an India rule only (Neil, 11/18/2026:
    # "Only applies to India"; Charmi: a US salaried person is paid the same
    # for 2 hours or 12). Anywhere else any time worked makes it a full day -
    # nothing is docked for a short day.
    in_india = india_contractor_pay.works_in_india(db, em, rate_row=rr)
    if not in_india:
        FULL_MIN = HALF_MIN = 1
    today = _employee_today(db, em)   # employee-LOCAL date, not UTC (boundary correctness)

    worked_by_day = {d["date"]: d.get("workedMin", 0) for d in card.get("days", [])}
    # Leave entered for the day (Sick Day / Vacation / Personal - the same
    # classes the hourly card uses). Leave applies to every pay type (Pranshu,
    # Oct 12): on salary a leave day DEDUCTS the day like an absence, whatever
    # the hours on the leave entry - only hours actually worked that day earn
    # it back (a full day's work: no deduction; half a day: half). Leave
    # minutes never earn weekend pay. The day's class is the first leave
    # segment's.
    leave_by_day = {}
    leave_min_by_day = {}
    for d in card.get("days", []):
        for s in d.get("segments", []):
            if s.get("payClass") in ("sick", "vacation", "personal"):
                leave_by_day.setdefault(d["date"], s["payClass"])
                leave_min_by_day[d["date"]] = leave_min_by_day.get(d["date"], 0) + int(s.get("leaveMin") or s.get("workedMin") or 0)
    # An open in-punch (no clock-out yet) means the person is mid-shift.
    open_by_day = {d["date"]: any(not s.get("out") for s in d.get("segments", []))
                   for d in card.get("days", [])}
    # Live "Late" for the CURRENT day only (salaried): the employee's shift start +
    # grace has passed in their LOCAL time and they've not clocked in yet. Flags a
    # no-show-so-far - NO deduction, since the day isn't over. Only when a shift start
    # is known; otherwise today stays "Upcoming" until they punch in.
    late_today = False
    _sh = _shift_start_for(db, em, datetime.strptime(today, "%Y-%m-%d").date())
    if _sh:
        try:
            _hh, _mm = (int(x) for x in _sh[0].split(":")[:2])
            _now = _shift_local_now(_sh[2])
            late_today = (_now.hour * 60 + _now.minute) >= (_hh * 60 + _mm + int(_sh[1] or 0))
        except (ValueError, TypeError):
            late_today = False

    holidays = _company_holidays_for_employee(db, em, m_start, m_end)
    # Weekend pay is an India rule only (Charmi, 11/06/2026): a US salaried
    # weekend day shows its hours and earns nothing extra.
    weekend_pay_on = india_contractor_pay.works_in_india(db, em, rate_row=rr)
    missed_full = missed_half = weekend_worked = 0
    leave_days = {"sick": 0, "vacation": 0, "personal": 0}
    # Why each deducted day was missed (Charmi, Oct 15 2026: "Missed days (3
    # full)" says nothing - "Sick x2, Personal x8" does). A leave punch names
    # its own type; otherwise approved FULL-day time off covering the day does
    # (requests are not auto-punched); otherwise it is plain Absent / Half Day.
    timeoff_by_day = {}
    for _t in (db.query(TimeOffRequest)
               .filter(TimeOffRequest.employee_email == em, TimeOffRequest.status == "approved",
                       TimeOffRequest.start_date <= m_end, TimeOffRequest.end_date >= m_start).all()):
        if (_t.start_time or "") or (_t.end_time or ""):
            continue   # a partial day off does not explain a whole missed day
        _d = date.fromisoformat(max(_t.start_date, m_start))
        _last = date.fromisoformat(min(_t.end_date, m_end))
        while _d <= _last:
            timeoff_by_day.setdefault(_d.isoformat(), (_t.type or "other").strip().lower() or "other")
            _d += timedelta(days=1)
    missed_reasons = {}   # reason -> {"full": n, "half": n}

    def _missed(reason: str, half: bool = False) -> None:
        r = missed_reasons.setdefault(reason, {"full": 0, "half": 0})
        r["half" if half else "full"] += 1
    deduction = base_pay = weekend_bonus = 0.0
    fixed_days = []
    # Closed early (Neil, 12/16/2026: someone who left or was suspended
    # mid-period): the days after the last day worked are not paid.
    import timesheet_review
    closed_thru = timesheet_review.closed_through(db, em, m_start)
    for i in range(days_in_month):
        dd = first + timedelta(days=i)
        ds = dd.isoformat()
        wm = worked_by_day.get(ds, 0)
        if closed_thru and ds > closed_thru:
            fixed_days.append({"date": ds, "workedMin": wm, "isWeekend": dd.weekday() >= 5, "future": ds > today,
                               "status": "after_last_day", "deduct": 0.0, "bonus": 0.0, "leaveClass": "",
                               "leaveMin": 0, "timeOff": "", "dailyRate": round(_daily_on(ds), 2),
                               "holidayName": ""})
            continue
        leave_cls = leave_by_day.get(ds, "")
        work_min = max(0, wm - leave_min_by_day.get(ds, 0))   # hours actually worked, leave aside
        has_open = open_by_day.get(ds, False)
        is_weekend = dd.weekday() >= 5      # Sat=5, Sun=6
        deduct = bonus = 0.0
        daily_d = _daily_on(ds)             # this day's rate (a raise mid-month lands here)
        # A bi-weekly period pays 1/26 of the year's salary (12 months / 26 periods).
        base_pay += _salary_on(ds) * 12 / 26 / _PAYPERIOD_DAYS if biweekly else _salary_on(ds) / days_in_month
        hol = holidays.get(ds)
        half_holiday = bool(hol) and hol.get("type") == "half_day" and not is_weekend
        # A HALF-DAY holiday pays for the half they weren't required to work,
        # not the whole day flat (Pranshu, Sep 22): work the expected half and
        # it's a FULL day's pay (half from the holiday, half from actually
        # working - no deduction at all, same as showing up on a normal day);
        # do no work at all and it's HALF a day's pay, but only once the day
        # has actually passed - never deduct a day that hasn't happened yet.
        # A full (mandatory/optional) holiday on the employee's own calendar
        # (see _company_holidays_for_employee) is paid - never deducted - as
        # long as they didn't happen to also be working (which keeps its own
        # status/credit instead).
        if half_holiday:
            if wm > 0 or has_open:
                status = "holiday_half_worked"     # worked their half - full pay
            elif ds < today:
                status = "holiday_half"                           # day's over, no work at all
                # Outside India a salary is never docked for a half-day holiday
                # (Charmi, 12/28/2026: Valinda's Christmas Eve lost half a day).
                if in_india:
                    deduct = daily_d / 2.0
                    _missed(timeoff_by_day.get(ds, "holiday_half"), half=True)
            elif ds > today:
                status = "upcoming"
            else:   # today, in progress - never deduct before the day is over
                status = "late" if late_today else "upcoming"
        elif hol and not is_weekend and not (wm > 0 or has_open):
            status = "holiday"
        elif leave_cls and not is_weekend:
            status = leave_cls              # leave: the day is deducted unless they also worked it (Oct 12)
            leave_days[leave_cls] += 1
            if not in_india:
                # Outside India a Sick / Vacation / Personal day is PAID leave
                # (Charmi, 11/18/2026: Valinda's Vacation day docked $236) -
                # it comes out of the leave balance, never off the salary.
                deduct = 0.0
            elif work_min >= FULL_MIN:
                deduct = 0.0
            elif work_min >= HALF_MIN:
                deduct = daily_d / 2.0; missed_half += 1; _missed(leave_cls, half=True)
            else:
                deduct = daily_d; missed_full += 1; _missed(leave_cls)
        elif is_weekend:
            if work_min > 0 or has_open:
                # A5: calculated from the day's rate and the hours actually
                # worked, never a typed amount (an open punch earns the floor
                # until the clock-out lands).
                status = "weekend_worked"; weekend_worked += 1
                bonus = _weekend_pay(daily_d, work_min, full_hours, currency) if weekend_pay_on else 0.0
            else:
                status = "weekend"
        elif has_open and ds >= today:
            status = "working"              # clocked in, still on shift today - no deduction yet
        elif wm >= FULL_MIN:
            status = "present"              # full day (full_day_hours minus an hour), never deducted
        elif ds > today:
            status = "upcoming"             # future weekday, nothing logged yet
        elif ds == today:
            # Today, in progress: never deduct - the day isn't over. With activity ->
            # Working. Otherwise, if their shift start + grace has passed with no punch
            # yet, a live "Late"; before the shift starts, "Upcoming". Half/absent only
            # bite once the day has fully elapsed.
            status = "working" if wm > 0 else ("late" if late_today else "upcoming")
        elif wm >= HALF_MIN:
            status = "half"; deduct = daily_d / 2.0; missed_half += 1   # past day, 4h up to a full day
            _missed(timeoff_by_day.get(ds, "half_day"), half=True)
        else:
            status = "absent"; deduct = daily_d; missed_full += 1       # past day, under 4h
            _missed(timeoff_by_day.get(ds, "absent"))
        deduction += deduct
        weekend_bonus += bonus
        fixed_days.append({"date": ds, "workedMin": wm, "isWeekend": is_weekend,
                           "future": ds > today,   # can't add a punch for a day that hasn't happened
                           "status": status, "deduct": round(deduct, 2), "bonus": round(bonus, 2),
                           "leaveClass": leave_cls, "leaveMin": leave_min_by_day.get(ds, 0),
                           # approved full-day time off covering the day, so the row names it
                           "timeOff": (_MISSED_LABELS.get(timeoff_by_day[ds], timeoff_by_day[ds].replace("_", " ").title())
                                       if ds in timeoff_by_day else ""),
                           "dailyRate": round(daily_d, 2),
                           "holidayName": (hol or {}).get("name", "")})

    # India Contractor policy: the month is priced by its reconciliation
    # instead (credits, the pool, recovery, Extra Time); the automatic weekend
    # pay and its floor do not apply (Neil, Oct 27 2026: "that policy is
    # overwritten now"). Nothing above changes for anyone else.
    _icp_extra = 0.0
    _icp_totals = None
    if _icp is not None:
        if _icp_frozen is not None:
            _icp_res = {"days": _icp_frozen.get("days") or {}, "totals": _icp_frozen.get("reconciliation") or {},
                        "claims": {ds: india_contractor_pay.claim_dict(c) for ds, c in
                                   india_contractor_pay.live_claims(db, em, m_start, m_end).items()}}
        else:
            _icp_res = india_contractor_pay.price_month(
                db, em, first=first, today=today, worked_by_day=worked_by_day,
                days_in_month=(min(days_in_month, (date.fromisoformat(closed_thru) - first).days + 1)
                               if closed_thru else days_in_month),
                leave_by_day=leave_by_day, leave_min_by_day=leave_min_by_day, open_by_day=open_by_day,
                holidays=holidays, daily_on=_daily_on,
                requested_by_day=india_contractor_pay.requested_leave(db, em, m_start, m_end))
        deduction, missed_full, missed_half, missed_reasons = _india_overlay(fixed_days, _icp_res, timeoff_by_day)
        weekend_bonus = 0.0
        _icp_totals = dict(_icp_res["totals"])
        _icp_extra = float(_icp_totals.get("extraTimePay") or 0)

    weekend_bonus = round(weekend_bonus, 2)
    base_pay = round(base_pay, 2)
    # Absences never take more than the month's pay (Oct 23: Aarav, absent all
    # 22 working days of June at 1/261 of a year's fee each, was "owed" -344.83
    # before his bonus). A month with no work pays 0, not less.
    deduction = round(min(deduction, base_pay), 2)
    total_pay = round(base_pay - deduction + weekend_bonus + _icp_extra, 2)
    _bt = {"totalPay": total_pay}
    _add_bonuses(card, _bt, _bonus_rows(db, em, m_start, m_end), db)
    total_pay = _bt["totalPay"]   # the finalize snapshot below already holds it
    # A finalized month is PINNED to its finalize-time result (day statuses key off
    # "today", so without this a mid-month finalize would drift as days elapse).
    if _frozen:
        deduction = _frozen.get("deduction", deduction)
        weekend_bonus = _frozen.get("weekendBonus", weekend_bonus)
        total_pay = _frozen.get("totalPay", total_pay)
        missed_full = _frozen.get("missedFullDays", missed_full)
        missed_half = _frozen.get("missedHalfDays", missed_half)
        if _frozen.get("missedReasons") is not None:
            missed_reasons = _frozen["missedReasons"]
        weekend_worked = _frozen.get("weekendDaysWorked", weekend_worked)
    # "Through 10/14 at X · From 10/15 at Y" when the salary changed mid-month.
    _cal = [(first + timedelta(days=i)).isoformat() for i in range(days_in_month)]
    rate_splits = _rate_splits(_cal, {ds: _salary_on(ds) for ds in _cal}, "monthlySalary") if _hist else []

    card["payType"] = "fixed"
    card["currency"] = currency
    card["monthlySalary"] = salary
    card["salaryForPeriod"] = base_pay          # pro-rated across a mid-month change
    card["rateSplits"] = rate_splits
    card["dailyRate"] = round(daily, 2)
    card["workingDaysInYear"] = working_days
    card["weekendMultiplier"] = _WEEKEND_MULT
    card["weekendFloor"] = _WEEKEND_FLOOR.get(currency, 0.0)
    # False: no weekend pay line or "Weekend OT" words. A finalized month that
    # was paid a weekend bonus keeps showing it.
    card["weekendPay"] = bool((weekend_pay_on and _icp is None) or weekend_bonus)
    card["fullDayHours"] = full_hours
    card["bands"] = {"fullMin": FULL_MIN, "halfMin": HALF_MIN}
    card["fixedDays"] = fixed_days
    card["totals"] = {**card.get("totals", {}),
                      "payType": "fixed", "monthlySalary": salary, "salaryForPeriod": base_pay,
                      "daysInMonth": days_in_month, "dailyRate": round(daily, 2),
                      "workingDaysInYear": working_days,
                      "missedFullDays": missed_full, "missedHalfDays": missed_half,
                      # [{reason, label, full, half}], most days first.
                      "missedReasons": _missed_reason_list(missed_reasons),
                      "weekendDaysWorked": weekend_worked,
                      "sickDays": leave_days["sick"], "vacationDays": leave_days["vacation"],
                      "personalDays": leave_days["personal"],
                      "deduction": deduction, "weekendBonus": weekend_bonus,
                      **({"bonusPay": _bt["bonusPay"]} if "bonusPay" in _bt else {}), "totalPay": total_pay}
    # Salary advance repayments come off the month's pay as its own line (the
    # grid's _compute_timecard put hourly figures there - replaced here).
    _add_advance_repayments(card, card["totals"], db, em, m_start, m_end)
    card["periodStart"], card["periodEnd"] = m_start, m_end
    card["periodDays"] = days_in_month
    card["periodKind"] = "biweekly" if biweekly else "month"
    if _icp is not None:
        # The Month-End Reconciliation the card, the PDF and the invoice show
        # (keys only on an in-scope card - every other card is unchanged).
        card["weekendFloor"] = 0.0
        card["indiaPolicy"] = {**_icp, "frozen": _icp_frozen is not None, "reconciliation": _icp_totals or {},
                               "extraTime": {"multiplier": india_contractor_pay.EXTRA_TIME_MULT,
                                             "hoursPerDay": india_contractor_pay.HOURS_PER_DAY,
                                             "hourlyEquivalent": round(daily / india_contractor_pay.HOURS_PER_DAY, 2),
                                             "rate": round(daily / india_contractor_pay.HOURS_PER_DAY
                                                           * india_contractor_pay.EXTRA_TIME_MULT, 2)}}
        _rt = _icp_totals or {}
        card["totals"].update({"extraTimeMin": int(_rt.get("extraTimeMin") or 0),
                               "extraTimePay": float(_rt.get("extraTimePay") or 0),
                               "recoveredHalfDays": int(_rt.get("recoveredHalves") or 0),
                               "unpaidHalfDays": int(_rt.get("unpaidHalves") or 0),
                               "poolMin": int(_rt.get("poolMin") or 0)})
    return card


# India Contractor policy: each day as the card shows it (Oct 27 2026).
_ICP_REASON = {"none": "absent", "half": "half_day"}


def _india_overlay(fixed_days: list, res: dict, timeoff_by_day: dict) -> tuple:
    """Puts the reconciliation onto the card's days: each day's credit, pool
    hours, claim and Extra Time, its deduction (the halves still unpaid after
    recovery, at that day's rate), no weekend pay. Returns (deduction,
    unpaid full days, unpaid half days, missed reasons) for the totals."""
    days, claims = res.get("days") or {}, res.get("claims") or {}
    deduction = 0.0
    full = half = 0
    reasons = {}
    for fd in fixed_days:
        ds = fd["date"]
        r = days.get(ds)
        if not r:
            continue
        kind, credit, state = r.get("kind"), r.get("credit"), r.get("state")
        status = r.get("status") or fd["status"]
        if not r.get("status"):
            if kind == "scheduled" and state == "past" and not fd.get("leaveClass"):
                status = {"full": "present", "half": "half", "none": "absent"}.get(credit, fd["status"])
            elif kind == "holiday":
                status = "holiday_worked" if fd.get("workedMin") else "holiday"
        unpaid = int(r.get("unpaidHalves") or 0)
        deduct = float(r.get("deduct") or 0)
        fd.update({"status": status, "deduct": round(deduct, 2), "bonus": 0.0,
                   "dayKind": kind, "credit": credit, "creditHalves": int(r.get("creditHalves") or 0),
                   "leaveHalves": int(r.get("leaveHalves") or 0), "missingHalves": int(r.get("missingHalves") or 0),
                   "recoveredHalves": int(r.get("recoveredHalves") or 0), "unpaidHalves": unpaid,
                   "poolMin": int(r.get("poolMin") or 0), "claimableMin": int(r.get("claimableMin") or 0),
                   "extraMin": int(r.get("extraMin") or 0), "extraPay": round(float(r.get("extraPay") or 0), 2),
                   "leaveCovered": bool(r.get("leaveHalves")), "leaveUsedMin": int(r.get("leaveUsedMin") or 0),
                   "leaveBucket": r.get("leaveBucket") or "", "claim": claims.get(ds),
                   # Paid from an approved time off request, no leave punch (Oct 27 2026).
                   "leaveFromRequest": bool(r.get("leaveFromRequest"))})
        deduction += deduct
        if unpaid:
            if unpaid == 2:
                full += 1
            else:
                half += 1
            reason = (fd.get("leaveClass") or timeoff_by_day.get(ds)
                      or ("holiday_half" if kind == "half_holiday" else _ICP_REASON.get(credit, "absent")))
            slot = reasons.setdefault(reason, {"full": 0, "half": 0})
            slot["full" if unpaid == 2 else "half"] += 1
    return deduction, full, half, reasons


def _pay_type(db: Session, em: str) -> str:
    rr = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
    return (getattr(rr, "pay_type", None) or "hourly") if rr else "hourly"


_AUTOLUNCH_KEY = "timeclock_autolunch"
_AUTOLUNCH_DEFAULT = {"enabled": False, "afterMin": 360, "deductMin": 30}
_AUTOLUNCH_MIN_AFTER = 60   # the shortest segment a lunch may be deducted from (11/02/2026)


# ── Pay rules per company (Settings redesign phase 4, Oct 23 2026) ─────────
# Punch rounding, auto-lunch and the CA break policy each layer defaults <-
# the tenant row <- a company's override (scoped_settings.py). Every reader
# resolves by the EMPLOYEE's company (_company_of): a company with no
# override reads the tenant row exactly as before, so nothing moves until an
# administrator saves one. The routes take ?company=<id> to read or save a
# company's own; `reset` drops it.

def _company_of(db: Session, email: str) -> str:
    return scoped_settings.company_of_email(db, email) if email else ""


def _pay_company(db: Session, company: str, user: dict | None = None) -> str:
    """The company a pay-rule call names ('' = the tenant row). With `user`,
    a company outside their reach (_visible_companies: the walls, a People
    grant limited to other companies) is not theirs to read or change: 404,
    as across every wall (11/02/2026)."""
    from models import HrEntity
    cid = (company or "").strip()
    if cid and not db.query(HrEntity.id).filter(HrEntity.id == cid).first():
        raise HTTPException(404, "Company not found.")
    if cid and user is not None:
        admit = _visible_companies(db, user)
        if admit is not None and cid not in admit:
            raise HTTPException(404, "Company not found.")
    return cid


def _pay_rule_payload(db: Session, key: str, cfg: dict, company_id: str, user: dict | None = None) -> dict:
    """A rule as the Settings screen reads it: the rule itself, whose it is,
    whether the company has one of its own, and the companies to pick from -
    with `user`, only the companies they may see (11/02/2026)."""
    from models import HrEntity
    admit = _visible_companies(db, user) if user is not None else None
    return {**cfg, "company": company_id, "hasOverride": scoped_settings.has_override(db, key, company_id),
            "companies": [{"id": e.id, "name": e.name or ""} for e in db.query(HrEntity).order_by(HrEntity.name).all()
                          if admit is None or e.id in admit]}


def _save_pay_rule(db: Session, key: str, cfg: dict, company_id: str, reset: bool, user: dict) -> None:
    # A company-limited administrator changes their own company's rule, never
    # the default for every company (the same line the shift settings draw).
    _require_company_manage(user, db, company_id, "pay rules")
    if reset and company_id:
        scoped_settings.reset(db, key, company_id)
    else:
        scoped_settings.save(db, key, company_id, cfg, user["email"])
    db.commit()


def _autolunch_cfg(db: Session, company_id: str = "") -> dict:
    """Auto-lunch deduction rule: deduct `deductMin` from a worked segment that ran
    at least `afterMin` with NO recorded break (the person forgot to clock lunch).
    Off by default so it never silently changes pay until an admin enables it."""
    cfg = scoped_settings.get(db, _AUTOLUNCH_KEY, _AUTOLUNCH_DEFAULT, company_id)
    try:
        cfg["enabled"] = bool(cfg.get("enabled"))
        cfg["afterMin"] = max(0, int(cfg.get("afterMin") or 0))
        cfg["deductMin"] = max(0, int(cfg.get("deductMin") or 0))
    except (ValueError, TypeError):
        cfg = dict(_AUTOLUNCH_DEFAULT)
    return cfg


@router.get("/payroll/autolunch")
def get_autolunch(company: str = "", user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    cid = _pay_company(db, company, user)
    return _pay_rule_payload(db, _AUTOLUNCH_KEY, _autolunch_cfg(db, cid), cid, user)


class AutoLunchIn(BaseModel):
    enabled: bool = False
    afterMin: int = 360
    deductMin: int = 30
    reset: bool = False


@router.put("/payroll/autolunch")
def set_autolunch(body: AutoLunchIn, company: str = "", user: dict = Depends(require_administrator),
                  db: Session = Depends(get_db)):
    cid = _pay_company(db, company, user)
    cfg = {"enabled": bool(body.enabled), "afterMin": max(0, int(body.afterMin)),
           "deductMin": max(0, int(body.deductMin))}
    # A deduction after 0 minutes would take lunch off every worked segment,
    # however short (11/02/2026): at least an hour, at most a day.
    if cfg["enabled"] and not (body.reset and cid) and not (_AUTOLUNCH_MIN_AFTER <= cfg["afterMin"] <= 24 * 60):
        raise HTTPException(400, "Deduct lunch after a shift of at least 60 minutes (and at most 24 hours).")
    if cfg["enabled"] and not (body.reset and cid) and cfg["deductMin"] >= cfg["afterMin"]:
        raise HTTPException(400, "The lunch deducted must be shorter than the shift it is taken from.")
    _save_pay_rule(db, _AUTOLUNCH_KEY, cfg, cid, body.reset, user)
    return _pay_rule_payload(db, _AUTOLUNCH_KEY, _autolunch_cfg(db, cid), cid, user)


# ── Punch rounding (SwipeClock parity) ─────────────────────────────────────────
# SwipeClock drops seconds from every punch and rounds to the nearest N minutes
# (site 47239: N=5, verified via the time card's "Show Unrounded Times" overlay,
# Jul 27 2026). Raw punch times stay on record; ROUNDED times drive the timecard
# math - exactly SwipeClock's model, and required for the parallel-run numbers
# to match 1:1.
_ROUNDING_KEY = "timeclock_rounding"
# OFF by default (Charmi, Sep 30): an admin turns it on under Settings > Global
# Settings > Time Clock when the company has a rounding policy. PROD carries an
# explicit nexus_settings row (enabled, nearest 5), so Greens' SwipeClock
# parity is unchanged by this default. Per company since Oct 23 2026: a
# company's override (scoped_settings) wins over the tenant row.
_ROUNDING_DEFAULT = {"enabled": False, "nearestMin": 5}


def _rounding_cfg(db: Session, company_id: str = "") -> dict:
    cfg = scoped_settings.get(db, _ROUNDING_KEY, _ROUNDING_DEFAULT, company_id)
    try:
        cfg["enabled"] = bool(cfg.get("enabled"))
        cfg["nearestMin"] = min(30, max(0, int(cfg.get("nearestMin") or 0)))
    except (ValueError, TypeError):
        cfg = dict(_ROUNDING_DEFAULT)
    return cfg


def _round_min(db: Session, email: str = "") -> int:
    """The active punch-rounding step (0 when rounding is off) - the value to pass
    to _day_summaries so its totals match the rounded PAY engine. With `email`,
    that person's company's rule."""
    c = _rounding_cfg(db, _company_of(db, email))
    return c["nearestMin"] if c["enabled"] else 0


def _round_punch(t: datetime, nearest: int) -> datetime:
    """Drop seconds, then round the minute-of-day to the nearest `nearest`
    (half rounds up): 1:22:00→1:20, 1:23:00→1:25, 9:04:00→9:05 at nearest=5."""
    t = t.replace(second=0, microsecond=0)
    if nearest <= 0:
        return t
    total = t.hour * 60 + t.minute
    rounded = int((total + nearest / 2) // nearest) * nearest
    return t.replace(hour=0, minute=0) + timedelta(minutes=rounded)


@router.get("/payroll/rounding")
def get_rounding(company: str = "", user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    cid = _pay_company(db, company, user)
    return _pay_rule_payload(db, _ROUNDING_KEY, _rounding_cfg(db, cid), cid, user)


class RoundingIn(BaseModel):
    enabled: bool = True
    nearestMin: int = 5
    reset: bool = False


@router.put("/payroll/rounding")
def set_rounding(body: RoundingIn, company: str = "", user: dict = Depends(require_administrator),
                 db: Session = Depends(get_db)):
    cid = _pay_company(db, company, user)
    cfg = {"enabled": bool(body.enabled), "nearestMin": min(30, max(0, int(body.nearestMin)))}
    _save_pay_rule(db, _ROUNDING_KEY, cfg, cid, body.reset, user)
    return _pay_rule_payload(db, _ROUNDING_KEY, _rounding_cfg(db, cid), cid, user)


# ── Time Sheet Approval Due (Neil, 12/02/2026, timesheet_approve_due.py) ─────
# How long after a period ends its Time Sheet must be approved, and by what
# time of day - the default and each company's own, like the pay rules.

@router.get("/payroll/approval-due")
def get_approval_due(company: str = "", user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    import timesheet_approve_due
    cid = _pay_company(db, company, user)
    return _pay_rule_payload(db, timesheet_approve_due.KEY, timesheet_approve_due.settings(db, cid), cid, user)


class ApprovalDueIn(BaseModel):
    days: int = 2
    time: str = "17:00"
    reset: bool = False


@router.put("/payroll/approval-due")
def set_approval_due(body: ApprovalDueIn, company: str = "", user: dict = Depends(require_administrator),
                     db: Session = Depends(get_db)):
    import timesheet_approve_due
    cid = _pay_company(db, company, user)
    if not (body.reset and cid):
        if not 0 <= int(body.days) <= timesheet_approve_due.MAX_DAYS:
            raise HTTPException(400, f"Choose 0 to {timesheet_approve_due.MAX_DAYS} days after the period ends.")
        if timesheet_approve_due.clean({"time": body.time})["time"] != (body.time or "").strip().zfill(5):
            raise HTTPException(400, "Choose a time of day.")
    cfg = timesheet_approve_due.clean({"days": body.days, "time": body.time})
    _save_pay_rule(db, timesheet_approve_due.KEY, cfg, cid, body.reset, user)
    return _pay_rule_payload(db, timesheet_approve_due.KEY, timesheet_approve_due.settings(db, cid), cid, user)


# ── India Contractor Policy (Neil, Oct 27 2026, india_contractor_pay.py) ─────
# Per company: the switch (on by default for an India company) and Policy
# Starts (11/01/2026 by default - months that start before it keep the old
# rules, so October is never re-priced). Same permissions as Punch Rounding.

def _india_policy_payload(db: Session, cid: str, user: dict | None = None) -> dict:
    cfg = india_contractor_pay.config(db, cid)
    out = _pay_rule_payload(db, india_contractor_pay.SETTING_KEY, cfg, cid, user)
    out.update({"defaultStart": india_contractor_pay.DEFAULT_START, "version": india_contractor_pay.POLICY_VERSION,
                "companyCountry": india_contractor_pay.company_country(db, cid) if cid else "",
                "enabled": india_contractor_pay.enabled_for_company(db, cid, cfg) if cid else None})
    return out


@router.get("/payroll/india-contractor-policy")
def get_india_contractor_policy(company: str = "", user: dict = Depends(require_team_read),
                                db: Session = Depends(get_db)):
    return _india_policy_payload(db, _pay_company(db, company, user), user)


class IndiaPolicyIn(BaseModel):
    mode: str = ""            # '' = the default (on for an India company), 'on', 'off'
    startDate: str = ""       # YYYY-MM-DD; '' = 11/01/2026
    reset: bool = False       # a company: back to the default for every company


@router.put("/payroll/india-contractor-policy")
def set_india_contractor_policy(body: IndiaPolicyIn, company: str = "", user: dict = Depends(require_administrator),
                                db: Session = Depends(get_db)):
    cid = _pay_company(db, company, user)
    mode = (body.mode or "").strip().lower()
    if mode and mode not in india_contractor_pay.MODES:
        raise HTTPException(400, "India Contractor Policy is on, off or the default.")
    start = (body.startDate or "").strip()[:10]
    if start:
        try:
            start = date.fromisoformat(start).isoformat()
        except ValueError:
            raise HTTPException(400, "Policy Starts must be a date.")
    _save_pay_rule(db, india_contractor_pay.SETTING_KEY,
                   {"mode": mode, "startDate": start or india_contractor_pay.DEFAULT_START}, cid, body.reset, user)
    return _india_policy_payload(db, cid, user)


# ── Payroll export codes (Neil, Oct 17 2026) ──────────────────────────────────
# The name each pay class carries in the QuickBooks IIF and the Intacct memo,
# per company (payroll_codes.py). Same permissions as Punch Rounding: team
# readers see it, administrators change it - and only for a company inside
# their company wall.

def _export_codes_company(db: Session, user: dict, company: str) -> str:
    from auth import company_ok, company_scope
    from models import HrEntity
    company = (company or "").strip()
    if company and not db.query(HrEntity.id).filter(HrEntity.id == company).first():
        raise HTTPException(404, "Company not found")
    if not company_ok(company, company_scope(user, db)):
        raise HTTPException(404, "Company not found")
    return company


def _export_codes_out(db: Session, company: str) -> dict:
    custom = payroll_codes.custom_codes(db, company)
    return {"company": company,
            "classes": [{"key": k, "default": d, "code": custom.get(k, d), "custom": k in custom}
                        for k, d in payroll_codes.PAY_CLASSES],
            "maxLength": payroll_codes.MAX_LEN,
            # The IIF header's COMPANYNAME for this company (Oct 19): HR's
            # saved name ('' = none), and what the file uses without one.
            "quickbooksCompanyName": payroll_codes.qb_company_override(db, company),
            "quickbooksCompanyDefault": payroll_codes.qb_company_default(db, company),
            "quickbooksCompanyMaxLength": payroll_codes.QB_COMPANY_MAX_LEN,
            # The TIMERHDR's COMPANYCREATETIME (Charmi, 11/03/2026) - off a
            # Timer Lists export of her QuickBooks company file. '' = none;
            # the IIF then carries 0 and QuickBooks may refuse the import.
            "quickbooksCreateTime": payroll_codes.qb_create_time_override(db, company),
            # Leave Customer:Job Blank in the IIF (Charmi, 11/06/2026).
            "quickbooksBlankJob": payroll_codes.blank_job(db, company),
            # Keep the old TIMERHDR lines - QuickBooks 2021 and earlier only
            # (Charmi, 11/12/2026: 2022+ imports through Import > IIF Files).
            "quickbooksTimerHeader": payroll_codes.timer_header(db, company)}


@router.get("/payroll/export-codes")
def get_export_codes(company: str = "", user: dict = Depends(require_team_read),
                     db: Session = Depends(get_db)):
    return _export_codes_out(db, _export_codes_company(db, user, company))


class ExportCodesIn(BaseModel):
    company: str = ""
    codes: dict = {}
    # None = leave the saved QuickBooks company name alone; '' clears it.
    quickbooksCompanyName: Optional[str] = None
    # None = leave the saved COMPANYCREATETIME alone; '' clears it (Charmi, 11/03/2026).
    quickbooksCreateTime: Optional[str] = None
    # None = leave the Customer:Job switch alone (Charmi, 11/06/2026).
    quickbooksBlankJob: Optional[bool] = None
    # None = leave the old Timer header switch alone (Charmi, 11/12/2026).
    quickbooksTimerHeader: Optional[bool] = None


@router.put("/payroll/export-codes")
def set_export_codes(body: ExportCodesIn, user: dict = Depends(require_administrator),
                     db: Session = Depends(get_db)):
    """Replace one company's export codes. A blank name (or the default
    itself) reads the default; `codes: {}` is Reset to Default."""
    company = _export_codes_company(db, user, body.company)
    try:
        payroll_codes.save_codes(db, company, body.codes if isinstance(body.codes, dict) else {}, user["email"])
        if body.quickbooksCreateTime is not None:
            payroll_codes.save_qb_create_time(db, company, body.quickbooksCreateTime, user["email"])
    except ValueError as e:      # two pay classes under one name, or a bad create time
        raise HTTPException(400, str(e))
    if body.quickbooksCompanyName is not None:
        payroll_codes.save_qb_company_name(db, company, body.quickbooksCompanyName, user["email"])
    if body.quickbooksBlankJob is not None:
        payroll_codes.save_blank_job(db, company, bool(body.quickbooksBlankJob), user["email"])
    if body.quickbooksTimerHeader is not None:
        payroll_codes.save_timer_header(db, company, bool(body.quickbooksTimerHeader), user["email"])
    return _export_codes_out(db, company)


# ── Shift differentials + call-back pay (Neil, Oct 17 2026) ──────────────────
# Off by default, per company (pay_premiums.py). Same permissions as Punch
# Rounding and the export codes: team readers see it, administrators change
# it - and only for a company inside their company wall.

def _premiums_out(db: Session, company: str) -> dict:
    sites = [{"id": w.id, "name": w.name or w.id} for w in company_sites(db, company)]
    return {"company": company, **pay_premiums.config(db, company), "sites": sites,
            "maxRules": pay_premiums.MAX_RULES}


@router.get("/payroll/premiums")
def get_pay_premiums(company: str = "", user: dict = Depends(require_team_read),
                     db: Session = Depends(get_db)):
    return _premiums_out(db, _export_codes_company(db, user, company))


class PayPremiumsIn(BaseModel):
    company: str = ""
    enabled: bool = False
    differentials: list = []
    callBack: dict = {}


@router.put("/payroll/premiums")
def set_pay_premiums(body: PayPremiumsIn, user: dict = Depends(require_administrator),
                     db: Session = Depends(get_db)):
    """Replace one company's shift differentials and call-back rule. A
    finalized period keeps the rules it was finalized with."""
    company = _export_codes_company(db, user, body.company)
    try:
        pay_premiums.save(db, company, {"enabled": body.enabled, "differentials": body.differentials,
                                        "callBack": body.callBack}, user["email"])
    except ValueError as e:
        raise HTTPException(400, str(e))
    return _premiums_out(db, company)


# ── Break policy (Charmi call, Aug 21) ─────────────────────────────────────────
# California rest breaks are PAID (10 min per work period); meal breaks are not.
# Greens' own policy on a 9-hour shift: up to 1 hour of UNPAID lunch + the paid
# 10-minute rest breaks. Until this shipped, every break minute was deducted as
# unpaid, so a legally paid 10-minute break silently shorted the day.
#   paidBreakMin - minutes of each rest break that are paid (CA: 10)
#   restMaxMin   - a break at or under this length is a REST break (eligible for
#                  the paid credit); anything longer is meal-length, fully unpaid
#   longBreakMin - a break over this length is flagged (long_break), and when the
#                  day's clock-out is what closed it, flagged missing_break_end -
#                  the "forgot to end my break" case that made a 8:45-5:30 day
#                  show 4h40m with no visible reason (Charmi, Aug 21)
# The paid credit applies only to employees on the 'ca' overtime rule and only
# when `enabled` - off by default so pay never changes until an admin turns it
# on. The long_break / missing_break_end FLAGS are always computed.
_BREAKPOLICY_KEY = "timeclock_breakpolicy"
_BREAKPOLICY_DEFAULT = {"enabled": False, "paidBreakMin": 10, "restMaxMin": 20, "longBreakMin": 75}


def _breakpolicy_cfg(db: Session, company_id: str = "") -> dict:
    cfg = scoped_settings.get(db, _BREAKPOLICY_KEY, _BREAKPOLICY_DEFAULT, company_id)
    try:
        cfg["enabled"] = bool(cfg.get("enabled"))
        cfg["paidBreakMin"] = max(0, int(cfg.get("paidBreakMin") or 0))
        cfg["restMaxMin"] = max(1, int(cfg.get("restMaxMin") or 1))
        cfg["longBreakMin"] = max(15, int(cfg.get("longBreakMin") or 75))
    except (ValueError, TypeError):
        cfg = dict(_BREAKPOLICY_DEFAULT)
    return cfg


def _break_cfg_for(db: Session, email: str, cfg: dict = None) -> dict:
    """The break policy as it applies to ONE employee - their company's rule
    (Oct 23) - and the paid rest-break credit only exists under California
    law, so `enabled` is forced off for federal/none-rule employees (India
    etc. - their local law is handled off-Nexus). Flags stay on for everyone."""
    cfg = cfg or _breakpolicy_cfg(db, _company_of(db, email))
    rr = db.query(PayrollRate).filter(PayrollRate.employee_email == email).first()
    rule = (getattr(rr, "overtime_rule", None) or "ca") if rr else "ca"
    return {**cfg, "enabled": cfg["enabled"] and rule == "ca"}


def _paid_break_allowance(worked_min: int) -> int:
    """How many paid 10-minute rest breaks a day earns under CA law: one per
    4 hours worked or major fraction thereof - none under 3.5h, one to 6h,
    two to 10h, three beyond (the schedule Charmi walked through on the call)."""
    if worked_min < 210:
        return 0
    if worked_min <= 360:
        return 1
    if worked_min <= 600:
        return 2
    return 3


def _paid_break_credit(windows: list, worked_min: int, cfg: dict) -> int:
    """Assign the paid rest-break credit across one day's break windows
    (chronological dicts with a 'min' duration). Each REST break (≤ restMaxMin)
    is paid up to paidBreakMin; meal-length breaks are fully unpaid. Mutates
    each window's paidMin and returns the day's total credited minutes."""
    for w in windows:
        w.setdefault("paidMin", 0)
    if not cfg.get("enabled"):
        return 0
    left = _paid_break_allowance(worked_min)
    credit = 0
    for w in windows:
        if left <= 0:
            break
        if w["min"] <= 0 or w["min"] > cfg["restMaxMin"]:
            continue
        w["paidMin"] = min(w["min"], cfg["paidBreakMin"])
        credit += w["paidMin"]
        left -= 1
    return credit


@router.get("/payroll/breakpolicy")
def get_breakpolicy(company: str = "", user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    cid = _pay_company(db, company, user)
    return _pay_rule_payload(db, _BREAKPOLICY_KEY, _breakpolicy_cfg(db, cid), cid, user)


class BreakPolicyIn(BaseModel):
    enabled: bool = False
    paidBreakMin: int = 10
    restMaxMin: int = 20
    longBreakMin: int = 75
    reset: bool = False


@router.put("/payroll/breakpolicy")
def set_breakpolicy(body: BreakPolicyIn, company: str = "", user: dict = Depends(require_administrator),
                    db: Session = Depends(get_db)):
    cid = _pay_company(db, company, user)
    cfg = {"enabled": bool(body.enabled), "paidBreakMin": max(0, int(body.paidBreakMin)),
           "restMaxMin": max(1, int(body.restMaxMin)), "longBreakMin": max(15, int(body.longBreakMin))}
    # A rest break is shorter than a long (meal) break (11/02/2026): with the
    # two crossed, one break would count as both.
    if not (body.reset and cid) and cfg["restMaxMin"] > cfg["longBreakMin"]:
        raise HTTPException(400, "The longest rest break must not be longer than a long break.")
    _save_pay_rule(db, _BREAKPOLICY_KEY, cfg, cid, body.reset, user)
    return _pay_rule_payload(db, _BREAKPOLICY_KEY, _breakpolicy_cfg(db, cid), cid, user)


@router.get("/team-exceptions")
def team_exceptions(start: str = "", end: str = "",
                    user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    """Per-employee missing-punch + exception counts over [start,end] for the
    manager's visible team - powers the timecard's employee sidebar (M/E flags)."""
    rows = _team_rows(db, start, end, only_emails=_visible_emails(db, user))
    out = []
    for r in rows:
        missing = exc = 0
        for d in (r.get("days") or {}).values():
            for f in d.get("flags", []):
                if f in ("missing_out", "missing_break_end"):
                    missing += 1
                elif f in ("out_of_fence", "adjusted", "long_break"):
                    exc += 1
        out.append({"email": r["email"], "name": r["name"], "workedMin": r["workedMin"],
                    "missing": missing, "exceptions": exc})
    return sorted(out, key=lambda x: (-(x["missing"] + x["exceptions"]), x["name"]))


# Paid leave entered ON the timecard (Charmi, Sep 21): a punch pair whose job
# category says Sick / Vacation is leave, not work. SwipeClock lists each as its
# own pay class ("Total Sick hours at $21.50/hr") under the Regular/Overtime
# lines and keeps those hours out of the overtime computation - so do we.
# Matched on the category text so "Sick", "Sick Day", "Sick Leave", "Vacation",
# "PTO", "Annual Leave" all classify without a fixed picklist.
_LEAVE_CLASSES = (
    ("sick", re.compile(r"\bsick\b", re.I)),
    ("vacation", re.compile(r"\b(vacation|pto|paid time off|annual leave)\b", re.I)),
    # Personal time (Neil, Oct 12): the third leave class a manager can enter
    # on someone's behalf - same base-rate, no-overtime treatment.
    ("personal", re.compile(r"\bpersonal\b", re.I)),
)


_MISSED_LABELS = {"sick": "Sick", "vacation": "Vacation", "personal": "Personal", "unpaid": "Unpaid Leave",
                  "other": "Other Leave", "absent": "Absent", "half_day": "Half Day", "holiday_half": "Half Holiday"}


def _missed_reason_list(reasons) -> list:
    """{reason: {full, half}} (or an already-built list from a finalized
    snapshot) -> [{reason, label, full, half}], most missed first."""
    if isinstance(reasons, list):
        return reasons
    out = [{"reason": k, "label": _MISSED_LABELS.get(k, k.replace("_", " ").title()),
            "full": v.get("full", 0), "half": v.get("half", 0)} for k, v in (reasons or {}).items()]
    return sorted(out, key=lambda r: (-(r["full"] + r["half"] / 2), r["label"]))


def _leave_class(category: str) -> str:
    """'' for worked time, else 'sick' / 'vacation' / 'personal'."""
    c = (category or "").strip()
    if not c:
        return ""
    for name, rx in _LEAVE_CLASSES:
        if rx.search(c):
            return name
    return ""


def _projected_out(last, at: str) -> TimePunch:
    """A clock-out that is never stored: closes an open shift at `at` for
    _compute_timecard's open_until projection. Not added to any session."""
    return TimePunch(id="projected-out", employee_email=last.employee_email, kind="out", at=at,
                     original_at="", local_date=last.local_date or "", tz_offset_min=last.tz_offset_min or 0,
                     lat="", lng="", accuracy_m=0, geo_status="no_location", work_site_id="",
                     work_site_name="", distance_m=0, source="projection", note="", adjusted_by="",
                     adjusted_at="", adjust_note="", voided=0, category="", created_by="", created_at="",
                     pending_at="", edit_reason="", edited_by="", edited_at="", edit_status="",
                     edit_reviewed_by="", edit_reviewed_at="", site_set_by="", batch_id="")


# Hourly company holidays are unpaid from this day on (Neil, 11/04/2026) -
# see the holiday block in _compute_timecard.
_HOURLY_HOLIDAYS_UNPAID_FROM = "2026-11-01"


def _time_rules(db: Session, company_id: str) -> dict:
    """A company's rules that turn punches into hours: rounding, auto-lunch, paid breaks."""
    return {"rounding": _rounding_cfg(db, company_id), "autoLunch": _autolunch_cfg(db, company_id),
            "breaks": _breakpolicy_cfg(db, company_id)}


def _kept_rules(fin_snap) -> dict:
    """The rules a finalized period was closed with ({} = not finalized, or before they were kept)."""
    try:
        kept = json.loads((fin_snap.note if fin_snap is not None else "") or "{}").get("timeRules")
    except (TypeError, ValueError, AttributeError):
        kept = None
    return kept if isinstance(kept, dict) else {}


def _rules_for(db: Session, em: str, fin_snap=None) -> dict:
    """The rules a card is worked out by: the ones its period was finalized
    with, else the person's company's today. A period finalized before they
    were kept (12/31/2026) still reads today's, as it always has."""
    now, kept = _time_rules(db, _company_of(db, em)), _kept_rules(fin_snap)
    return {k: {**v, **(kept.get(k) or {})} for k, v in now.items()}


def _compute_timecard(db: Session, em: str, start: str, end: str, round_min: Optional[int] = None,
                      reprice: bool = False, open_until: str = "") -> dict:
    """Per-day in/out segments, CA/federal overtime split, and wage totals off
    the HR-set hourly rate over [start, end]. Punch times are rounded per the
    SwipeClock-parity rule (_rounding_cfg - nearest 5 min by default) before any
    math; raw times ride along per segment for the unrounded view. Also
    aggregates break minutes and (when web capture ran) idle minutes so the
    timesheet can show a worked/break/idle composition bar.

    reprice=True is for the Retro Pay report only (retro_pay.py): a finalized
    period keeps its snapshot OT rule but prices each day off the CURRENT rate
    history instead of the snapshot rate - what the period would pay today.
    Read only; every other caller leaves it False.
    `open_until` (a UTC ISO time) is a PROJECTION for overtime_watch.py: a
    shift still open at the end of the punches is closed at that time for the
    math only (nothing is stored), so the minutes so far go through the same
    rounding, breaks, auto-lunch, leave and overtime rules as the time sheet."""
    # The period's own punches: a shift that starts on the last day keeps its
    # clock-out after midnight, and one that started the evening before `start`
    # is the period before's whole (_own_punches). So every count below is this
    # period's alone.
    punches = _period_punches(db, em, start, end)
    _geo_fix = _live_geo(db, em, punches)
    if open_until and punches and punches[-1].kind != "out":
        punches = punches + [_projected_out(punches[-1], open_until)]

    def _geo_of(p):
        g = _geo_fix.get(p.id)
        if g:
            return g["geo_status"], g.get("work_site_name") or "", g.get("work_site_id") or ""
        return (p.geo_status or ""), (p.work_site_name or ""), (p.work_site_id or "")
    _punch_by_id = {p.id: p for p in punches}

    def _dist_of(pid):
        """Metres to the site named on the punch - for an Out of Location
        punch, how far the nearest allowed site was."""
        g = _geo_fix.get(pid)
        if g:
            return int(g.get("distance_m") or 0)
        q = _punch_by_id.get(pid)
        return int(q.distance_m or 0) if q else 0
    # SwipeClock-parity rounding: rounded times drive ALL math below; the raw
    # punch strings are still emitted per segment so the UI can offer a
    # "show unrounded times" view, mirroring SwipeClock exactly. Every pay
    # rule below is the employee's company's (Oct 23).
    _fin_snap = _finalized_row(db, em, start, end)
    _rules = _rules_for(db, em, _fin_snap)
    _rnd = _rules["rounding"]
    # round_min override: fixed-salary employees pass 0 (no rounding) since their pay
    # is day-based, not per-minute - nearest-5 rounding just makes real punch times
    # look wrong (e.g. 9:46 -> 9:45). Hourly keeps SwipeClock rounding (round_min=None).
    _rmin = round_min if round_min is not None else (_rnd["nearestMin"] if _rnd["enabled"] else 0)
    rate_row = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
    rate = float(rate_row.hourly_rate) if rate_row else 0.0
    rule = (getattr(rate_row, "overtime_rule", None) or "ca") if rate_row else "ca"
    # Pay priced per day (Charmi, Sep 30): each day is paid at the rate in
    # effect THAT day (payroll_rate_history), so a raise effective mid-period
    # applies from its date. `rate` below is the rate in effect on the period's
    # last day - the headline figure - and `_rate_for_day` prices the days.
    _hist = _rate_history(db, em)
    _day_rate_cache = {}

    def _rate_for_day(d: str) -> float:
        if d not in _day_rate_cache:
            _day_rate_cache[d] = float(_rate_on(db, em, d, hist=_hist, rate_row=rate_row)["hourlyRate"])
        return _day_rate_cache[d]
    if _hist:
        rate = _rate_for_day(end or start)
    # A FINALIZED period is frozen at the rate + OT rule it was finalized with, so a
    # later raise or rule switch never retro-reprices an already-paid timecard
    # (finalize snapshots these into the approval row's note). The snapshot -
    # each day's rate since Oct 17 2026, one rate before - stays authoritative
    # over the history.
    _frozen_rates = {}
    _snap_prem = None   # CA meal/rest premiums frozen at finalize (ca_breaks.py), when any
    if _fin_snap and _fin_snap.note:
        try:
            _sn = json.loads(_fin_snap.note)
            if isinstance(_sn, dict) and "rate" in _sn:
                rule = _sn.get("rule") or rule
                if isinstance(_sn.get("breakPremiums"), list):
                    _snap_prem = _sn["breakPremiums"]
                if not reprice:
                    rate = float(_sn.get("rate") or 0.0)
                    _hist = []
                    # Finalized since Oct 17 2026: each day keeps the rate it was
                    # priced at ("rates"); older snapshots hold one rate for all.
                    # reprice=True (Retro Pay) skips all of this and prices each
                    # day from TODAY's history.
                    _frozen_rates = _sn.get("rates") if isinstance(_sn.get("rates"), dict) else {}
                    _rate_for_day = lambda d, _r=rate, _f=_frozen_rates: float(_f.get(d, _r))   # noqa: E731 - pinned to the snapshot
        except Exception:   # noqa: BLE001 - a bad snapshot must not break the timecard
            pass
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == em).first()
    dept = (emp.department if emp else "") or ""
    # Break policy: flags always; the paid rest-break credit only for CA-rule
    # employees with the policy enabled (must mirror _day_summaries).
    _bp = _rules["breaks"]
    _bp_eff = {**_bp, "enabled": _bp["enabled"] and rule == "ca"}
    _long_min = _bp_eff["longBreakMin"]
    # CA meal detection + meal/rest premiums (Neil, Oct 17 2026 - ca_breaks.py):
    # CA-rule HOURLY people only. Nothing below adds a key for anyone else, or
    # for a CA day with nothing to flag or pay.
    _ca_hourly = ca_breaks.in_scope(db, em, rate_row, rule, emp=emp, _load_rate=False)
    _ca_waivers = ca_breaks.waiver_rows(db, em) if _ca_hourly else []
    # The waiver's signed / revoked dates are compared on the employee's own
    # calendar: the offset of their latest punch in the window (JS convention).
    _tz_last = (punches[-1].tz_offset_min or 0) if punches else 0

    days_out = []
    total_reg = total_ot = total_dt = total_sick = total_vac = total_personal = total_break = total_paid_break = missing_punches = 0
    edited_punches = sum(1 for p in punches if p.adjusted_by or p.edit_status == "approved")
    pending_edits = sum(1 for p in punches if p.edit_status == "pending")

    # Pair across the FULL ordered punch sequence - NOT bucketed per day - so a
    # shift that spans midnight (in one night, out the next morning) stays a single
    # segment. Each finished segment is attributed to the day the shift STARTED
    # (the in-punch's local_date), which is where a night worker expects their
    # hours to land.
    segs_by_day = {}   # local_date -> [segment, ...]
    open_in = open_in_at = open_in_at_r = open_in_id = open_in_date = None
    open_in_site = open_in_geo = open_in_site_id = open_in_cat = None
    open_in_note = ""
    open_in_pend = open_in_estat = open_in_ereason = open_in_adjnote = ""
    open_break = None
    open_break_at = ""
    open_break_id = ""   # the break_start punch - Delete This Break voids it (Oct 15 2026)
    brk = 0.0
    seg_breaks = []   # this segment's break windows: {start, end, min, implicit, startId, endId}
    sflags = set()

    def _flush_missing():
        # An in that never got an out → record it as a missing_out on its own day.
        nonlocal missing_punches
        segs_by_day.setdefault(open_in_date, []).append(
            {"in": open_in_at, "out": "", "inR": open_in_at_r, "outR": "", "inId": open_in_id, "outId": "",
             "workedMin": 0, "flags": sorted(sflags | {"missing_out"}), "_break": int(round(brk)),
             "breaks": list(seg_breaks),
             "note": open_in_note,
             "workSite": open_in_site or "", "workSiteId": open_in_site_id or "", "geo": open_in_geo or "", "category": open_in_cat or "",
             "geoOut": "", "workSiteOut": "", "workSiteOutId": "", "distance": _dist_of(open_in_id), "distanceOut": 0,
             "inPendingAt": open_in_pend, "inEditStatus": open_in_estat, "inEditReason": open_in_ereason,
             "outPendingAt": "", "outEditStatus": "", "outEditReason": "",
             "inAdjustNote": open_in_adjnote, "outAdjustNote": ""})
        missing_punches += 1

    for p in punches:
        t = _parse_iso(p.at)
        if t is None:
            continue
        if _rmin:
            t = _round_punch(t, _rmin)
        if p.kind == "in":
            if open_in is not None:      # a new in without an out closes the prior as missing
                _flush_missing()
            open_in, open_in_at, open_in_id, open_in_date = t, p.at, p.id, p.local_date
            open_in_at_r = t.strftime("%Y-%m-%dT%H:%M:%S")
            open_in_note = (p.note or "").strip()
            open_in_geo, open_in_site, open_in_site_id = _geo_of(p)
            open_in_cat = getattr(p, "category", "") or ""
            open_in_pend, open_in_estat, open_in_ereason = (p.pending_at or ""), (p.edit_status or ""), (p.edit_reason or "")
            open_in_adjnote = (p.adjust_note or "")
            open_break, brk, sflags = None, 0.0, set()
            open_break_at, open_break_id, seg_breaks = "", "", []
            if open_in_geo == "out_of_fence":
                sflags.add("out_of_fence")
            if p.source in MANUAL_SOURCES:
                sflags.add("manual")
            if p.adjusted_by:
                sflags.add("adjusted")
        elif p.kind == "out":
            if open_break is not None:
                _bm = (t - open_break).total_seconds() / 60
                brk += _bm
                # Break closed by the day's clock-out, not its own break-end punch.
                # Long ones are the forgotten-break-end case that silently turned
                # hours into unpaid break with nothing visible on the card
                # (Charmi, Aug 21) - flag them loudly for correction.
                seg_breaks.append({"start": open_break_at, "end": p.at,
                                   "min": int(round(_bm)), "implicit": True,
                                   "startId": open_break_id, "endId": ""})
                if _bm > _long_min:
                    sflags.add("missing_break_end")
                open_break = None
            if open_in is not None:
                # An unconfirmed END-OF-DAY AUTO clock-out (timeclock_watch): the
                # segment keeps BOTH punches - the 11:59 PM time shows on the card
                # and stays inline-editable - but pays ZERO minutes and carries the
                # missing_out flag, so sign-off is blocked until a human confirms
                # the real end time (then it prices normally on the next load).
                if _unconfirmed_auto_out(p):
                    segs_by_day.setdefault(open_in_date, []).append(
                        {"in": open_in_at, "out": p.at, "inR": open_in_at_r,
                         "outR": t.strftime("%Y-%m-%dT%H:%M:%S"),
                         "inId": open_in_id, "outId": p.id,
                         "workedMin": 0,
                         "flags": sorted(sflags | {"missing_out", "auto_clock_out"}),
                         # _break 0, matching _day_summaries: a held day reports 0
                         # break minutes in BOTH engines (the real break punches
                         # still show as pills via `breaks` for context).
                         "_break": 0, "breaks": list(seg_breaks),
                         "note": (p.note or "").strip(),
                         "workSite": open_in_site or "", "workSiteId": open_in_site_id or "",
                         "geo": open_in_geo or "", "category": open_in_cat or "",
                         "geoOut": _geo_of(p)[0], "workSiteOut": _geo_of(p)[1], "workSiteOutId": _geo_of(p)[2], "distance": _dist_of(open_in_id), "distanceOut": _dist_of(p.id),
                         "inPendingAt": open_in_pend, "inEditStatus": open_in_estat, "inEditReason": open_in_ereason,
                         "outPendingAt": (p.pending_at or ""), "outEditStatus": (p.edit_status or ""), "outEditReason": (p.edit_reason or ""),
                         "inAdjustNote": open_in_adjnote, "outAdjustNote": (p.adjust_note or "")})
                    missing_punches += 1
                    open_in = None
                    sflags, brk, seg_breaks = set(), 0.0, []
                    continue
                # Forgotten clock-out guard: an in that only meets an out more than
                # a full max-shift later is a missed punch, not a real stint. Pairing
                # it would bridge to a far-later stint's out and pay a phantom
                # 25h/71h segment (with bogus CA double-time). Close the in as a
                # missing-out (unpaid, flagged) and drop this out as an orphan -
                # SwipeClock behavior - so the manager fixes it instead of paying it.
                if (t - open_in).total_seconds() / 60 > _MAX_SHIFT_MIN:
                    _flush_missing()
                    open_in = None
                    sflags, brk, seg_breaks = set(), 0.0, []
                    continue
                if p.adjusted_by:
                    sflags.add("adjusted")
                mins = int(round((t - open_in).total_seconds() / 60 - brk))
                # Punch notes travel with the segment (SwipeClock shows them as a
                # note line under the day) - auto-generated edit notes excluded.
                _notes = " · ".join(n for n in (open_in_note, (p.note or "").strip())
                                    if n and n not in ("payroll edit",))
                segs_by_day.setdefault(open_in_date, []).append(
                    {"in": open_in_at, "out": p.at, "inR": open_in_at_r, "outR": t.strftime("%Y-%m-%dT%H:%M:%S"),
                     "inId": open_in_id, "outId": p.id,
                     "workedMin": max(0, mins), "flags": sorted(sflags), "_break": int(round(brk)),
                     "breaks": list(seg_breaks),
                     "note": _notes,
                     "workSite": open_in_site or "", "workSiteId": open_in_site_id or "", "geo": open_in_geo or "", "category": open_in_cat or "",
                     "geoOut": _geo_of(p)[0], "workSiteOut": _geo_of(p)[1], "workSiteOutId": _geo_of(p)[2], "distance": _dist_of(open_in_id), "distanceOut": _dist_of(p.id),
                     "inPendingAt": open_in_pend, "inEditStatus": open_in_estat, "inEditReason": open_in_ereason,
                     "outPendingAt": (p.pending_at or ""), "outEditStatus": (p.edit_status or ""), "outEditReason": (p.edit_reason or ""),
                     "inAdjustNote": open_in_adjnote, "outAdjustNote": (p.adjust_note or "")})
                open_in = None
                seg_breaks = []
            elif not end or (p.local_date or "") <= end:
                # A clock-out with no open clock-in (Oct 1). The sign-off check
                # (_day_summaries -> out_without_in) blocks Agree on it, and it
                # used to be dropped here - so the card showed an empty day while
                # Agree said "a clock-out with no clock-in", with nothing on
                # screen to fix. It now shows on its day as "Missing -> out",
                # counted, with the same flag. The fetched day after `end` only
                # lends its out to an overnight shift, as before.
                segs_by_day.setdefault(p.local_date, []).append(
                    {"in": "", "out": p.at, "inR": "", "outR": t.strftime("%Y-%m-%dT%H:%M:%S"),
                     "inId": "", "outId": p.id, "workedMin": 0, "flags": ["out_without_in"], "_break": 0,
                     "breaks": [], "note": (p.note or "").strip(),
                     "workSite": "", "workSiteId": "", "geo": "", "category": getattr(p, "category", "") or "",
                     "geoOut": _geo_of(p)[0], "workSiteOut": _geo_of(p)[1], "workSiteOutId": _geo_of(p)[2],
                     "distance": 0, "distanceOut": _dist_of(p.id),
                     "inPendingAt": "", "inEditStatus": "", "inEditReason": "",
                     "outPendingAt": (p.pending_at or ""), "outEditStatus": (p.edit_status or ""), "outEditReason": (p.edit_reason or ""),
                     "inAdjustNote": "", "outAdjustNote": (p.adjust_note or "")})
                missing_punches += 1
        elif p.kind == "break_start":
            if open_break is None and open_in is not None:
                open_break, open_break_at, open_break_id = t, p.at, p.id
        elif p.kind == "break_end":
            if open_break is not None:
                _bm = (t - open_break).total_seconds() / 60
                brk += _bm
                seg_breaks.append({"start": open_break_at, "end": p.at,
                                   "min": int(round(_bm)), "implicit": False,
                                   "startId": open_break_id, "endId": p.id})
                if _bm > _long_min:
                    sflags.add("long_break")
                open_break = None
    if open_in is not None:
        _flush_missing()

    # Auto-lunch: deduct a lunch from a long segment that recorded no break, before
    # any totals/overtime are computed (so the deduction flows through to pay).
    al = _rules["autoLunch"]
    # SwipeClock's payroll record is the hours worked as paid (Charmi,
    # 11/12/2026): a segment loaded from it never gets an auto-lunch - its
    # lunch is already the gap between its pairs (Ashley 09/14: 8:25-2:30,
    # 3:25-5:40 lost 30 min). Batches whose reason starts "SwipeClock".
    _rec_batches = {p.batch_id for p in punches if p.batch_id
                    and (getattr(p, "entry_source", "") or "") == _RECORD_SOURCE}
    _sw_batches = {b for (b,) in db.query(TimeEntryBatch.id).filter(
        TimeEntryBatch.id.in_(_rec_batches), TimeEntryBatch.reason.like("SwipeClock%")).all()} if _rec_batches else set()

    def _from_swipeclock(s):
        p = _punch_by_id.get(s.get("inId"))
        return bool(p and p.batch_id in _sw_batches)
    total_deducted = 0
    for segs in segs_by_day.values():
        for s in segs:
            ded = 0
            s["payClass"] = _leave_class(s.get("category"))
            # A leave block (sick / vacation) is entered as a whole - no lunch
            # was taken out of it, so nothing to deduct.
            if al["enabled"] and al["deductMin"] and s.get("out") and not s["payClass"] and \
               not _from_swipeclock(s) and \
               s["workedMin"] >= al["afterMin"] and int(s.get("_break", 0)) == 0:
                ded = min(al["deductMin"], s["workedMin"])
                s["workedMin"] -= ded
                total_deducted += ded
            s["deductedMin"] = ded

    # CA paid rest breaks: credit the paid portion of each rest break BACK onto
    # the segment that contained it, before totals/overtime - a paid break stays
    # on the clock. Basis for the per-day allowance = the day's pre-credit worked
    # time. Applied identically in _day_summaries so attested == paid.
    day_paid_break = {}
    for d, segs in segs_by_day.items():
        # Auto-held segments (unconfirmed auto clock-out) are 0-paid days - their
        # break windows must not earn a paid-break credit either.
        wins = [w for s in segs if s.get("out") and "auto_clock_out" not in (s.get("flags") or [])
                and not s.get("payClass") for w in s.get("breaks", [])]
        credit = _paid_break_credit(wins, sum(s["workedMin"] for s in segs if not s.get("payClass")), _bp_eff)
        day_paid_break[d] = credit
        if credit:
            for s in segs:
                s["workedMin"] += sum(w.get("paidMin", 0) for w in s.get("breaks", []))

    # Per-day worked totals (from the paired segments), then apply the employee's
    # overtime law per workweek.
    day_total, day_break_m, day_segs, day_leave = {}, {}, {}, {}
    for d, segs in segs_by_day.items():
        if end and d > end:      # the extra fetched day only lends its out-punch
            continue
        # Sick / vacation blocks are paid at the base rate and never feed the
        # overtime split - only WORKED minutes go through the OT law below.
        lv = {"sick": 0, "vacation": 0, "personal": 0}
        for s in segs:
            if s.get("payClass"):
                lv[s["payClass"]] += s["workedMin"]
        day_leave[d] = lv
        day_total[d] = sum(s["workedMin"] for s in segs if not s.get("payClass"))
        day_break_m[d] = sum(s.pop("_break", 0) for s in segs)
        day_segs[d] = segs

    # Split each workweek (Sunday-anchored) into reg / ot@1.5x / dt@2x per day.
    by_week = {}
    for d in day_total:
        by_week.setdefault(_week_start_str(d), True)
    day_split = {}   # date -> (reg, ot, dt)
    for wk in by_week:
        wk0 = datetime.strptime(wk, "%Y-%m-%d")
        seq = [(wk0 + timedelta(days=i)).strftime("%Y-%m-%d") for i in range(7)]
        for sd, split in zip(seq, _ot_split([day_total.get(s, 0) for s in seq], rule)):
            if sd in day_total:
                day_split[sd] = split

    reg_pay = ot_pay = dt_pay = sick_pay = vac_pay = personal_pay = 0.0
    # Premiums: one hour at the day's regular rate per meal / rest premium on a
    # worked day; never minutes worked, never in the overtime split above. A
    # finalized period reads the list frozen in its snapshot.
    _prem_rows = ca_breaks.premium_rows(db, em, start, end, include_removed=True) if _ca_hourly else []
    _prem_src = (_snap_prem if _snap_prem is not None
                 else [{"date": p.local_date, "kind": p.kind} for p in _prem_rows if p.status == "active"])
    # A finalized period that froze premiums keeps paying them even if the
    # person has since left the CA rule (the snapshot is the record).
    # TODO (owner decision pending, Ferra v. Loews 2021): California's
    # "regular rate of compensation" for a premium may include shift
    # differentials and other nondiscretionary pay. Kept at the day's BASE
    # rate here until Neil decides; pay_premiums.py has the differentials.
    _prem_lines = (ca_breaks.premium_lines(_prem_src, {d for d, m in day_total.items() if m > 0}, _rate_for_day)
                   if (_ca_hourly or _snap_prem is not None) else {})
    meal_prem_n = rest_prem_n = 0
    meal_prem_pay = rest_prem_pay = 0.0
    for d in sorted(day_total):
        reg, ot, dt = day_split.get(d, (day_total[d], 0, 0))
        segs = day_segs[d]
        rate_d = _rate_for_day(d)   # the rate in effect on THIS day
        # Attribute the day's reg/ot/dt across its segments in worked order so the
        # per-segment amount stays sensible (overtime accrues on the later hours).
        rr, oo, dd = reg, ot, dt
        for seg in segs:
            wm = seg["workedMin"]
            if seg.get("payClass"):
                seg["regMin"], seg["otMin"], seg["dtMin"] = 0, 0, 0
                seg["leaveMin"] = wm
                seg["amount"] = round(wm / 60 * rate_d, 2)
                continue
            s_reg = min(wm, rr); rr -= s_reg
            s_ot = min(wm - s_reg, oo); oo -= s_ot
            s_dt = min(wm - s_reg - s_ot, dd); dd -= s_dt
            seg["regMin"], seg["otMin"], seg["dtMin"] = s_reg, s_ot, s_dt
            seg["amount"] = round(s_reg / 60 * rate_d + s_ot / 60 * rate_d * _OT_MULT
                                  + s_dt / 60 * rate_d * _DT_MULT, 2)
        sick_m, vac_m, personal_m = day_leave[d]["sick"], day_leave[d]["vacation"], day_leave[d]["personal"]
        total_reg += reg; total_ot += ot; total_dt += dt
        total_sick += sick_m; total_vac += vac_m; total_personal += personal_m
        total_break += day_break_m[d]
        total_paid_break += day_paid_break.get(d, 0)
        reg_pay += reg / 60 * rate_d
        ot_pay += ot / 60 * rate_d * _OT_MULT
        dt_pay += dt / 60 * rate_d * _DT_MULT
        sick_pay += sick_m / 60 * rate_d
        vac_pay += vac_m / 60 * rate_d
        personal_pay += personal_m / 60 * rate_d
        # workedMin stays the day's FULL paid minutes (work + leave) - it is the
        # number the employee attests and the sign-off compares, and SwipeClock's
        # day total / TOTALS line count leave hours the same way.
        days_out.append({"date": d, "weekStart": _week_start_str(d), "segments": segs,
                         "workedMin": reg + ot + dt + sick_m + vac_m + personal_m,
                         "regMin": reg, "otMin": ot, "dtMin": dt,
                         "sickMin": sick_m, "vacationMin": vac_m, "personalMin": personal_m,
                         "rate": rate_d,
                         "breakMin": day_break_m[d], "paidBreakMin": day_paid_break.get(d, 0)})
        if _ca_hourly:
            _meal = ca_breaks.detect_day(segs, ca_breaks.waiver_on(_ca_waivers, d, _tz_last))
            if _meal:
                days_out[-1]["meal"] = _meal
        if _prem_lines:
            _pl = _prem_lines.get(d) or {}
            if "meal" in _pl:
                days_out[-1].update({"mealPremiumMin": 60, "mealPremiumPay": _pl["meal"]})
                meal_prem_n += 1
                meal_prem_pay += _pl["meal"]
            if "rest" in _pl:
                days_out[-1].update({"restPremiumMin": 60, "restPremiumPay": _pl["rest"]})
                rest_prem_n += 1
                rest_prem_pay += _pl["rest"]

    reg_pay, ot_pay, dt_pay = round(reg_pay, 2), round(ot_pay, 2), round(dt_pay, 2)
    sick_pay, vac_pay, personal_pay = round(sick_pay, 2), round(vac_pay, 2), round(personal_pay, 2)
    meal_prem_pay, rest_prem_pay = round(meal_prem_pay, 2), round(rest_prem_pay, 2)
    worked_min = total_reg + total_ot + total_dt + total_sick + total_vac + total_personal
    # "Through 10/14 at X · From 10/15 at Y" - the rate runs across the period's
    # calendar days (every day, not only worked ones, so the split date is the
    # raise's real effective date).
    _cal_days = []
    if start and end and end >= start:
        _d0 = datetime.strptime(start, "%Y-%m-%d").date()
        _n = (datetime.strptime(end, "%Y-%m-%d").date() - _d0).days + 1
        _cal_days = [(_d0 + timedelta(days=i)).isoformat() for i in range(min(_n, 62))]
    rate_splits = _rate_splits(_cal_days, {d: _rate_for_day(d) for d in _cal_days}, "rate") if (_hist or _frozen_rates) else []

    # Company holidays for an HOURLY employee are UNPAID days off (Neil,
    # 11/04/2026: "no one gets paid on the holiday technically if they are
    # hourly because they did not work on the holiday. Holidays are days off
    # for hourly employees."). History: Pranshu's b9746cfc (Sep 22) credited
    # full_day_hours x rate per holiday (half for a half-day holiday, on top of
    # the hours worked) as holidayPay / holidayMin, which flowed into totalPay,
    # the IIF Holiday Pay line, Intacct, retro pay and readiness - that credit
    # is gone. The INFORMATION stays so the Time Sheet can say "Veterans Day -
    # office closed": a holiday they did not work is still a day entry
    # (isHoliday, holidayName, holidayType, workedMin 0) and a worked holiday
    # day is tagged with holidayName / holidayType - its hours are paid as
    # ordinary worked hours, nothing more. holiday_pay stays in the summary
    # at 0 (old readers keep working); holidayDays counts the period's holidays,
    # worked or not - a count, never pay.
    # Fixed-salary employees have their OWN holiday handling in _fixed_card (which
    # reuses this function only for the day/segment grid) - skip here so their
    # "days" list doesn't get synthetic zero-work entries on top of that.
    # Effective date (review 11/04/2026): holidays before the 11/01/2026 pay
    # period keep the credit they were paid with, so a finalized period, its
    # IIF / Intacct re-export, its PDF and retro pay never change after the
    # fact; holidays from 11/01/2026 on are unpaid days off.
    holiday_pay = 0.0
    holiday_days = 0
    if ((getattr(rate_row, "pay_type", None) or "hourly") if rate_row else "hourly") == "hourly":
        _days_by_date = {d["date"]: d for d in days_out}
        _full_day_hours = float(getattr(rate_row, "full_day_hours", 8) or 8) if rate_row else 8.0
        for hd, hol in _company_holidays_for_employee(db, em, start, end).items():
            if hd < start or (end and hd > end):
                continue
            is_half = hol.get("type") == "half_day"
            worked = day_total.get(hd, 0) > 0      # a Sick / PTO-only day is not "worked"
            credit = _hol_min = 0
            if hd < _HOURLY_HOLIDAYS_UNPAID_FROM and not (worked and not is_half):
                credit = round(_full_day_hours * (0.5 if is_half else 1.0) * _rate_for_day(hd), 2)
                _hol_min = int(round(_full_day_hours * 60 * (0.5 if is_half else 1.0)))
                holiday_pay += credit
            if not worked:
                holiday_days += 1                  # office-closed days off, a count - never pay
            if hd in _days_by_date:
                # A real day entry already exists (they punched in) - tag it
                # instead of pushing a second, conflicting entry for the date.
                _days_by_date[hd]["holidayType"] = hol.get("type", "mandatory")
                _days_by_date[hd]["holidayName"] = hol.get("name", "")
                _days_by_date[hd]["holidayWorked"] = worked
                if credit:
                    _days_by_date[hd]["holidayPay"] = credit
                    _days_by_date[hd]["holidayMin"] = _hol_min
            else:
                entry = {"date": hd, "weekStart": _week_start_str(hd), "segments": [],
                         "workedMin": 0, "regMin": 0, "otMin": 0, "dtMin": 0,
                         "breakMin": 0, "paidBreakMin": 0,
                         "isHoliday": True, "holidayName": hol.get("name", ""),
                         "holidayType": hol.get("type", "mandatory")}
                if credit:
                    entry.update(holidayPay=credit, holidayMin=_hol_min)
                days_out.append(entry)
        holiday_pay = round(holiday_pay, 2)
        if any(d.get("isHoliday") for d in days_out):
            days_out.sort(key=lambda d: d["date"])

    # Idle estimate for the composition bar (best-effort, from web capture): a
    # frame whose idle-at-capture ≥ 4 min stands in for one capture interval of
    # idle time. Only meaningful while the browser capture was actively sharing;
    # 0 otherwise. Capped at worked so active never goes negative.
    interval_min = max(1, int(_get_policy(db, _company_of(db, em)).interval_minutes or 5))
    idle_frames = _idle_frame_count(db, em, start, end)
    idle_min = min(worked_min, idle_frames * interval_min)
    active_min = max(0, worked_min - idle_min)

    # Job-costing subtotals - worked minutes + wage per category (SwipeClock cost
    # accounting). Uncategorised segments group under "Uncategorised".
    cat_agg = {}
    for d in days_out:
        for s in d["segments"]:
            c = (s.get("category") or "").strip() or "Uncategorised"
            a = cat_agg.setdefault(c, {"category": c, "workedMin": 0, "pay": 0.0})
            a["workedMin"] += s.get("workedMin", 0)
            a["pay"] = round(a["pay"] + (s.get("amount") or 0), 2)
    by_category = sorted(cat_agg.values(), key=lambda x: -x["workedMin"])

    # Billable time BY LOCATION (Neil, Aug 25 - split shifts across rental
    # properties). Each segment is already attributed to the work site it was
    # clocked in from; roll worked-minutes + wage up per site so maintenance
    # time at each property is quantified for billing. A worker who clocks out
    # at property A and in at property B produces two segments and bills each
    # correctly; the mobile ping trail (see /billable-by-location) captures an
    # A->B move within a single clock-in.
    loc_agg = {}
    for d in days_out:
        for s in d["segments"]:
            wid, wname = _seg_site(s)
            wname = wname or ("No location" if not wid else wid)
            key = wid or wname
            a = loc_agg.setdefault(key, {"workSiteId": wid, "workSite": wname, "workedMin": 0, "pay": 0.0})
            a["workedMin"] += s.get("workedMin", 0)
            a["pay"] = round(a["pay"] + (s.get("amount") or 0), 2)
    by_location = sorted(loc_agg.values(), key=lambda x: -x["workedMin"])

    # Pending add/remove punch requests in this window - surfaced ON the timecard
    # (grouped by their local date) so HR can approve/reject in-context, not only
    # from the separate Punch requests tab. Inline time EDITS already ride on their
    # segment; these are the add/remove asks that have no existing punch to attach to.
    preqs = _pending_punch_requests(db, em, start, end)
    pending_requests = [{"id": r.id, "action": r.action, "punchKind": r.punch_kind,
                         "at": r.at, "localDate": r.local_date, "reason": r.reason,
                         "targetPunchId": r.target_punch_id, "employeeName": r.employee_name,
                         "createdAt": r.created_at, "status": r.status,
                         "fixId": r.fix_id or "", "fixText": r.fix_text or ""} for r in preqs]

    # Punch History on hover (Neil, Oct 16 - SwipeClock's popup): where each
    # punch came from, its exact time, and who entered or changed it. A manual
    # or changed punch reads bold on the card.
    _src = {"web": "Web browser", "mobile": "Mobile app", "manual": "Entered by a manager",
            "self_manual": "Missed punch entered by the employee",
            "offline": "Recorded offline, synced later", "auto_eod": "Auto clock-out at end of day"}
    _names = {}

    def _who(e):
        if e and e not in _names:
            _names[e] = _display_name(db, e)
        return _names.get(e, "")
    # Color banding (Pranshu, Oct 19 - SwipeClock's green / blue): "clock" is a
    # punch exactly as the clock took it, "byHr" one HR entered or last changed
    # (timesheet_review.is_hr: the HR contact, an administrator or a Full HR grant).
    import timesheet_review as _tsr
    _hr_actor = {}

    def _by_hr(p):
        actor = (p.adjusted_by if p.adjusted_at else p.created_by if p.source == "manual" else "") or ""
        if actor and actor not in _hr_actor:
            _hr_actor[actor] = _tsr.is_hr(db, actor, em)
        return bool(actor) and _hr_actor[actor]
    def _rec(p):   # Add Time From Record (Oct 27 2026): HR keyed it in from a record
        return (getattr(p, "entry_source", "") or "") == _RECORD_SOURCE
    punch_meta = {p.id: {"kind": p.kind, "at": p.at, "originalAt": p.original_at or "",
                         "source": "Entered By HR From Record" if _rec(p) else _src.get(p.source or "", p.source or ""),
                         "ip": p.ip or "",
                         "site": p.work_site_name or "", "manual": p.source in MANUAL_SOURCES,
                         "createdBy": _who(p.created_by), "createdAt": p.created_at or "",
                         "adjustedBy": _who(p.adjusted_by), "adjustedAt": p.adjusted_at or "",
                         "adjustNote": p.adjust_note or "",
                         "clock": not p.adjusted_at and (p.source or "") not in ("manual", "self_manual", "auto_eod", "projection"),
                         "byHr": _by_hr(p),
                         # An employee's proposed time on THIS punch. The card's
                         # segment fields only carry the clock-in's and clock-out's,
                         # so a pending edit on a break punch was saved but never
                         # shown (Miranda, Oct 20).
                         "pendingAt": p.pending_at or "", "editStatus": p.edit_status or "",
                         # Only while a break change waits: every other card stays as it was.
                         **({"fixId": _fix_of(p)[0], "fixText": _fix_of(p)[1], "localDate": p.local_date or ""} if _fix_of(p)[0] else {}),
                         "editReason": p.edit_reason or "",
                         # The employee's edit and its decision, after the fact
                         # (Neil, Oct 29 2026): asked for what, when, decided by
                         # whom, with the note.
                         "editRequestedAt": getattr(p, "edit_requested_at", "") or "",
                         "editedBy": _who(p.edited_by), "editedAt": p.edited_at or "",
                         "editReviewedBy": _who(p.edit_reviewed_by), "editReviewedAt": p.edit_reviewed_at or "",
                         "editNote": getattr(p, "edit_note", "") or "",
                         # The record's tag: the card and the PDF say "Entered By HR
                         # From Record" with the reason (recordBatches has the rest).
                         **({"entrySource": _RECORD_SOURCE, "batchId": p.batch_id or "",
                             "recordReason": p.note or ""} if _rec(p) else {})} for p in punches}

    # Shift differentials + call-back pay (pay_premiums.py) - off by default
    # per company; while off nothing below changes.
    _prem_cfg = _pay_premiums_for(db, em, rate_row, _fin_snap)
    _prem = pay_premiums.price_days(
        _prem_cfg, days_out, tz_of=lambda pid: getattr(_punch_by_id.get(pid), "tz_offset_min", 0),
        site_of=lambda s: _seg_site(s)[0],
        round_at=lambda iso: _premium_time(iso, _rmin)) if _prem_cfg else None

    # CA meal / rest premiums (ca_breaks.py): their own pay classes, only on a card that has any.
    _prem_totals = ({"mealPremiumMin": meal_prem_n * 60, "mealPremiumPay": meal_prem_pay,
                     "restPremiumMin": rest_prem_n * 60, "restPremiumPay": rest_prem_pay}
                    if (meal_prem_n or rest_prem_n) else {})
    _card_extra = {"breakPremiums": [ca_breaks.premium_dict(p) for p in _prem_rows]} if _prem_rows else {}
    # A non-pay marker the screens use to show the CA meal / rest tools
    # (rateSet is a pay key, stripped for the manager tier) - ca_breaks.in_scope.
    if _ca_hourly:
        _card_extra["caBreaks"] = True
    card = {"email": em, "start": start, "end": end, "rate": rate, "rateSet": rate_row is not None,
            **_card_extra,
            "rateSplits": rate_splits,   # >1 entry = the rate changed inside this period
            "dept": dept, "overtimeRule": rule, "days": days_out, "punchMeta": punch_meta,
            "rounding": {"enabled": _rnd["enabled"], "nearestMin": _rnd["nearestMin"]},
            "autoLunch": {"enabled": al["enabled"], "afterMin": al["afterMin"], "deductMin": al["deductMin"]},
            "breakPolicy": _bp,
            "byCategory": by_category, "byLocation": by_location,
            "pendingRequests": pending_requests,
            "totals": {"regMin": total_reg, "otMin": total_ot, "dtMin": total_dt,
                       "sickMin": total_sick, "vacationMin": total_vac, "personalMin": total_personal,
                       "regPay": reg_pay, "otPay": ot_pay, "dtPay": dt_pay,
                       "holidayPay": holiday_pay, "holidayDays": holiday_days,   # 0 for holidays from 11/01/2026 (Neil, 11/04/2026); holidayDays = days off
                       "sickPay": sick_pay, "vacationPay": vac_pay, "personalPay": personal_pay,
                       "totalPay": round(reg_pay + ot_pay + dt_pay + holiday_pay + sick_pay + vac_pay + personal_pay
                                         + meal_prem_pay + rest_prem_pay, 2),
                       **_prem_totals,
                       "breakMin": total_break, "paidBreakMin": total_paid_break,
                       "workedMin": worked_min, "deductedMin": total_deducted,
                       "activeMin": active_min, "idleMin": idle_min,
                       "missingPunches": missing_punches, "editedPunches": edited_punches,
                       "pendingEdits": pending_edits}}
    if _prem is not None:
        pay_premiums.add_totals(card["totals"], _prem)
    _add_bonuses(card, card["totals"], _bonus_rows(db, em, start, end), db)
    _add_advance_repayments(card, card["totals"], db, em, start, end)
    return card


def _premium_time(iso: str, rmin: int):
    """A raw punch time as the time sheet's math sees it (rounded when
    rounding is on), naive UTC - for pay_premiums' break windows."""
    t = _parse_iso(iso)
    if t is None:
        return None
    return (_round_punch(t, rmin) if rmin else t).replace(tzinfo=None)


def _pay_premiums_for(db: Session, em: str, rate_row, fin_snap=None) -> dict:
    """The differential / call-back rules that price this person's card, or
    {} (off). A finalized period uses ONLY the rules frozen in its snapshot
    (none = off). Hourly, time-tracked people only."""
    if fin_snap is not None:
        # Finalized: only what was frozen with it. A period finalized before
        # this feature (or while it was off, or with no readable snapshot at
        # all) stays off - turning it on never re-prices a locked period.
        try:
            snap = json.loads(fin_snap.note or "")
        except (TypeError, ValueError):
            snap = None
        if not isinstance(snap, dict) or not isinstance(snap.get("premiums"), dict) \
                or (snap.get("payType") or "hourly") != "hourly":
            return {}
        cfg = pay_premiums.clean(snap["premiums"])
    else:
        if rate_row is not None and (getattr(rate_row, "pay_type", None) or "hourly") != "hourly":
            return {}
        cfg = pay_premiums.config(db, _company_of(db, em))
    if not pay_premiums.active(cfg) or is_time_tracking_exempt(db, em):
        return {}
    return cfg


_RANGE_MAX_DAYS = 366


def _sub_rollup(rows: list, lead: list, key) -> list:
    """byCategory / byLocation minus the lead-in days' share (the rows hold
    workedMin + pay); a row left with nothing is dropped."""
    out = {key(r): dict(r) for r in rows}
    for r in lead:
        a = out.get(key(r))
        if a is not None:
            a["workedMin"] = a.get("workedMin", 0) - r.get("workedMin", 0)
            a["pay"] = round(a.get("pay", 0) - r.get("pay", 0), 2)
    return sorted((a for a in out.values() if a["workedMin"] or a["pay"]), key=lambda x: -x["workedMin"])


def _range_card(db: Session, em: str, start: str, end: str) -> dict:
    """A custom date range on an hourly Time Sheet (Neil, 11/05/2026) - a VIEW,
    never a pay period. Overtime is decided per Sunday-Saturday week, so the
    card is worked out from the Sunday on or before `start` and the lead-in days
    (that Sunday to the day before `start`) are taken back out: the lead card's
    figures are exactly those days' share, because a day's overtime split only
    depends on the days before it in its week. Advance repayments belong to a
    pay period and are left off."""
    try:
        d0, d1 = datetime.strptime(start, "%Y-%m-%d"), datetime.strptime(end, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "Pick a From and a To date.")
    if d1 < d0:
        raise HTTPException(400, "The To date is before the From date.")
    if (d1 - d0).days + 1 > _RANGE_MAX_DAYS:
        raise HTTPException(400, "A custom range can be up to one year.")
    wk = _week_start_str(start)
    card = _compute_timecard(db, em, wk, end)
    if wk < start:
        lead = _compute_timecard(db, em, wk, (d0 - timedelta(days=1)).strftime("%Y-%m-%d"))
        t = card["totals"]
        for k, v in lead["totals"].items():
            tv = t.get(k)
            if isinstance(v, bool) or isinstance(tv, bool) or not isinstance(v, (int, float)) or not isinstance(tv, (int, float)):
                continue
            t[k] = round(tv - v, 2) if isinstance(tv, float) or isinstance(v, float) else tv - v
        card["days"] = [d for d in card["days"] if d["date"] >= start]
        card["pendingRequests"] = [r for r in card.get("pendingRequests") or [] if (r.get("localDate") or "") >= start]
        if "bonuses" in card:
            card["bonuses"] = [b for b in card["bonuses"] if (b.get("date") or "") >= start]
        card["byCategory"] = _sub_rollup(card.get("byCategory") or [], lead.get("byCategory") or [], lambda r: r.get("category"))
        card["byLocation"] = _sub_rollup(card.get("byLocation") or [], lead.get("byLocation") or [],
                                         lambda r: r.get("workSiteId") or r.get("workSite"))
    card.pop("advanceRepayments", None)
    card["totals"].pop("advanceRepayment", None)
    card["totals"].pop("netPay", None)
    card["start"], card["end"] = start, end
    card["customRange"] = {"start": start, "end": end}
    return card


@router.get("/payroll")
def payroll_timecard(email: str, start: str, end: str, custom: bool = False,
                     user: dict = Depends(require_team_read),
                     _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    """Manager timecard (incl. $ pay) for one employee - requires a fresh step-up
    MFA (require_stepup). See _compute_timecard. `custom=true` is a custom
    date range on an hourly card (_range_card): a view with no review, sign-off
    or invoice; a fixed-salary person still gets their month."""
    em = email.strip().lower()
    scope = _visible_emails(db, user)
    if scope is not None and em not in scope:
        raise HTTPException(403, "Outside your team")
    own = em == (user.get("email") or "").lower()   # your own card never shows the manager's notes (Neil, Oct 12)
    if custom and _pay_type(db, em) != "fixed":
        card = _range_card(db, em, start, end)
        if em == (user.get("email") or "").lower():
            for _d in card.get("days") or []:
                _d.pop("meal", None)
        card["notes"] = _timecard_notes(db, em, start, end, own=own)
        card["outMarks"] = time_off_marks.by_day(db, em, start, end)   # Did Not Show, Sick ...
        card["zoneKey"] = _employee_zone_key(db, em)
        return _no_pay(db, user, card)
    if _pay_type(db, em) == "fixed":
        # Fixed-salary employees are paid by the calendar month; `start` anchors it.
        card = _fixed_card(db, em, start or _employee_today(db, em))
        card.update(_signoff_state(db, em, card["periodStart"], card["periodEnd"]))
        card["review"] = _review_state(db, em, card["periodStart"], user, team=True, card=card)
        # The Notes column is on the monthly card too (Sep 29).
        card["notes"] = _timecard_notes(db, em, card["periodStart"], card["periodEnd"], own=own)
        card["outMarks"] = time_off_marks.by_day(db, em, card["periodStart"], card["periodEnd"])   # Did Not Show, Sick ...
        card["zoneKey"] = _employee_zone_key(db, em)   # India staff open in India time (Oct 20)
        card.update(_invoice_keys(db, em, card["periodStart"], card["periodEnd"], user))
        if card.get("indiaPolicy"):
            # Approve / decline Extra Time on the card (Oct 27 2026): HR, the
            # HR contact or a Global Admin - never the contractor themself.
            from routers import extra_time
            card["extraTimeCanDecide"] = extra_time.can_decide(db, user.get("email") or "", em)
        _card_record_batches(db, user, em, card)   # Add Time From Record's tag (Oct 27 2026)
        return _no_pay(db, user, card)
    card = _compute_timecard(db, em, start, end)
    _card_record_batches(db, user, em, card)   # Add Time From Record's tag (Oct 27 2026)
    if em == (user.get("email") or "").lower():
        # Your own card: no CA meal flag, as on /my-payroll (Charmi, Oct 20).
        for _d in card.get("days") or []:
            _d.pop("meal", None)
    card.update(_signoff_state(db, em, start, end))
    card["review"] = _review_state(db, em, start, user, team=True, card=card)
    card["notes"] = _timecard_notes(db, em, start, end, own=own)
    card["outMarks"] = time_off_marks.by_day(db, em, start, end)   # Did Not Show, Sick ...
    # The zone the card opens in for this employee (Visesh, Oct 20 2026):
    # India-based staff read in India time, US staff in California time,
    # unless the viewer picked the other one (lib/displayTz.js).
    card["zoneKey"] = _employee_zone_key(db, em)
    card.update(_invoice_keys(db, em, start, end, user))
    return _no_pay(db, user, card)


def _invoice_keys(db: Session, em: str, start: str, end: str, viewer: dict | None = None) -> dict:
    """`contractor` and `invoice` on a card (contractor_invoices.py, Oct 21);
    `viewer` (HR's view of someone's card) adds Approve & Send when allowed."""
    try:
        from routers import contractor_invoices
        return contractor_invoices.card_keys(db, em, start, end, viewer)
    except Exception as e:  # noqa: BLE001 - the card must still load
        print(f"[contractor-invoices] card keys failed for {em}: {type(e).__name__}: {e}")
        return {"contractor": False, "invoice": None}


def _timecard_notes(db: Session, email: str, start: str, end: str, *, own: bool = False) -> dict:
    """{date: {note, by, at, employeeNote, employeeNoteAt}} - the notes on this
    person's days. `own=True` is the employee's OWN card (/my-payroll): only
    their note travels, the manager/HR note never does (Neil, Oct 12 -
    "Supervisor Notes should not be visible to the employees")."""
    rows = (db.query(TimecardNote)
            .filter(TimecardNote.employee_email == email,
                    TimecardNote.date >= (start or "0"), TimecardNote.date <= (end or "9")).all())
    out = {}
    for r in rows:
        mgr = "" if own else (r.note or "").strip()
        emp = (r.employee_note or "").strip()
        if not mgr and not emp:
            continue
        out[r.date] = {"note": mgr, "by": "" if own else (r.updated_by or ""), "at": "" if own else (r.updated_at or ""),
                       "employeeNote": emp, "employeeNoteAt": r.employee_note_at or ""}
    return out


class TimecardNoteIn(BaseModel):
    email: str
    date: str               # YYYY-MM-DD
    note: str = ""          # "" clears it


@router.put("/timecard-notes")
def set_timecard_note(body: TimecardNoteIn, user: dict = Depends(require_team_write),
                      db: Session = Depends(get_db)):
    """Write (or clear) the Notes cell for one day of one person's timecard
    (Charmi, Sep 29). Managers/HR inside their team scope only. A note never
    changes hours, so it stays editable after the period is finalized."""
    em = (body.email or "").strip().lower()
    day = (body.date or "").strip()[:10]
    try:
        datetime.strptime(day, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "date must be YYYY-MM-DD")
    if not em:
        raise HTTPException(400, "email is required")
    scope = _visible_emails(db, user)
    if scope is not None and em not in scope:
        raise HTTPException(403, "Outside your team")
    text = (body.note or "").strip()[:2000]
    rid = f"{em}|{day}"
    row = db.query(TimecardNote).filter(TimecardNote.id == rid).first()
    if not text:
        if row:
            # The employee's own note on the same day stays (Oct 12).
            if (row.employee_note or "").strip():
                row.note, row.updated_by, row.updated_at = "", "", ""
            else:
                db.delete(row)
            db.commit()
        return {"date": day, "note": "", "by": "", "at": ""}
    now = _now_iso()
    if row is None:
        row = TimecardNote(id=rid, employee_email=em, date=day)
        db.add(row)
    row.note, row.updated_by, row.updated_at = text, user["email"], now
    try:
        db.commit()
    except IntegrityError:
        # Two saves of the same new note raced (Enter, then the box losing
        # focus): both found no row and both inserted, and the second hit the
        # primary key - a 500 on dev (Sep 29). The row is there now; update it.
        db.rollback()
        row = db.query(TimecardNote).filter(TimecardNote.id == rid).first()
        row.note, row.updated_by, row.updated_at = text, user["email"], now
        db.commit()
    return {"date": day, "note": text, "by": user["email"], "at": now}


def _bonus_rows(db: Session, em: str, start: str, end: str) -> list:
    """The live bonuses on a person's period (models.TimecardBonus), oldest first.
    Who has any bonus at all is read once per session: most cards have none,
    and payroll readiness builds one per person (its query budget)."""
    who = db.info.get("_bonus_emails")
    if who is None:
        who = db.info["_bonus_emails"] = {e for (e,) in db.query(TimecardBonus.employee_email)
                                          .filter(TimecardBonus.removed_at == "").distinct()}
    if em not in who:
        return []
    return (db.query(TimecardBonus)
            .filter(TimecardBonus.employee_email == em, TimecardBonus.removed_at == "",
                    TimecardBonus.date >= (start or "0"), TimecardBonus.date <= (end or "9"))
            .order_by(TimecardBonus.created_at).all())


def _add_bonuses(card: dict, totals: dict, rows: list, db: Session) -> None:
    """Bonuses (Neil, Oct 22): their own lines on the card, added to totalPay -
    keys only on a card that has any, so every other card stays as it was."""
    if not rows:
        return
    from timesheet_review import display_name
    card["bonuses"] = [{"id": b.id, "date": b.date, "description": b.description or "",
                        "amount": round(float(b.amount or 0), 2), "by": b.created_by or "", "at": b.created_at or "",
                        "byName": display_name(db, b.created_by) if b.created_by else ""}
                       for b in rows]
    totals["bonusPay"] = round(sum(x["amount"] for x in card["bonuses"]), 2)
    totals["totalPay"] = round(float(totals.get("totalPay") or 0) + totals["bonusPay"], 2)


def _add_advance_repayments(card: dict, totals: dict, db: Session, em: str, start: str, end: str) -> None:
    """Salary advance repayments (salary_advance.py, Neil, Oct 27 2026): one
    "Salary Advance Repayment" line per installment in the period. A
    deduction from what is paid out, not a cut in wages - `totalPay` stays the
    gross the exports' wage lines and taxes read; `advanceRepayment` and
    `netPay` ride only on a card that has a line, so every other card is
    unchanged."""
    import salary_advance
    card.pop("advanceRepayments", None)
    totals.pop("advanceRepayment", None)
    totals.pop("netPay", None)
    lines = salary_advance.card_lines(db, em, start, end, float(totals.get("totalPay") or 0), card.get("currency") or "")
    if not lines:
        return
    card["advanceRepayments"] = lines
    totals["advanceRepayment"] = round(sum(x["applied"] for x in lines), 2)
    totals["netPay"] = round(float(totals.get("totalPay") or 0) - totals["advanceRepayment"], 2)


class TimecardBonusIn(BaseModel):
    email: str
    date: str               # YYYY-MM-DD, a day of the period it pays in
    description: str
    amount: float


def _bonus_guard(db: Session, user: dict, em: str, day: str) -> None:
    """Who may change a bonus. Neil, Oct 23: "a bonus should not require anyone
    to reapprove. It can be added at the very end by HR also. No employee will
    need to validate the bonus as it was not guaranteed base pay" - so it is
    NOT locked like the hours: no review step, no new signature, and HR adds
    it even to a finalized period (a manager up to finalization)."""
    import timesheet_review
    scope = _visible_emails(db, user)
    if scope is not None and em not in scope:
        raise HTTPException(403, "Outside your team")
    if em == (user.get("email") or "").lower():
        raise HTTPException(403, "A bonus on your own Time Sheet is added by someone else")
    if _finalized_row(db, em, day) and not timesheet_review.is_hr(db, user.get("email") or "", em):
        raise HTTPException(403, "This pay period is finalized - only HR can add or remove a bonus on it now.")


def _bonus_told(db: Session, user: dict, row: TimecardBonus, added: bool) -> None:
    """Tell the employee - always, with the amount: nothing about their pay
    changes without them hearing (Neil / Pranshu, Oct 22). Nothing for them to
    do: a bonus needs no approval or signature (Neil, Oct 23)."""
    import timesheet_review
    start, end, _pt = timesheet_review.period_for(db, row.employee_email, row.date)
    rr = db.query(PayrollRate).filter(PayrollRate.employee_email == row.employee_email).first()
    import timesheet_pdf
    amt = timesheet_pdf.money(row.amount, (rr.currency if rr else "") or "USD")
    who = timesheet_review.display_name(db, user["email"])
    span = f"{timesheet_review.us_date(start)} - {timesheet_review.us_date(end)}"
    if added:
        title, line = "Bonus Added to Your Time Sheet", f"{who} added a bonus to your time sheet for {span}: {row.description} - {amt}."
    else:
        title, line = "Bonus Removed from Your Time Sheet", f"{who} removed the bonus \"{row.description}\" ({amt}) from your time sheet for {span}."
    _hr_notify(db, row.employee_email, title, f"{line} Nothing for you to do - a bonus needs no approval or signature.",
               ref_id=row.id, requested_by=user["email"],
               action={"view": "timeclock", "sub": "timecard", "email": row.employee_email, "start": start, "payType": _pt})


@router.post("/bonuses")
def add_timecard_bonus(body: TimecardBonusIn, user: dict = Depends(require_team_write),
                       _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    """A manager or HR adds a bonus to one person's pay period, with why
    (Neil, Oct 22). No approval or signature follows (Neil, Oct 23) - see
    _bonus_guard."""
    em = (body.email or "").strip().lower()
    day = (body.date or "").strip()[:10]
    try:
        datetime.strptime(day, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "date must be YYYY-MM-DD")
    desc = (body.description or "").strip()[:500]
    if not em or not desc:
        raise HTTPException(400, "Say what the bonus is for")
    if not math.isfinite(body.amount) or body.amount <= 0 or body.amount > 10_000_000:
        raise HTTPException(400, "Enter a bonus amount above zero")
    people_guard.refuse_acting(user, "Pay")   # never through Act As, as in HR (Neil, 12/29/2026)
    _bonus_guard(db, user, em, day)
    row = TimecardBonus(id=str(uuid.uuid4()), employee_email=em, date=day, description=desc,
                        amount=round(body.amount, 2), created_by=user["email"], created_at=_now_iso())
    db.add(row)
    db.info.pop("_bonus_emails", None)
    _bonus_told(db, user, row, True)
    db.commit()
    return {"id": row.id}


@router.delete("/bonuses/{bonus_id}")
def remove_timecard_bonus(bonus_id: str, user: dict = Depends(require_team_write),
                          _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    row = db.query(TimecardBonus).filter(TimecardBonus.id == bonus_id, TimecardBonus.removed_at == "").first()
    if row is None:
        raise HTTPException(404, "Bonus not found")
    people_guard.refuse_acting(user, "Pay")
    _bonus_guard(db, user, row.employee_email, row.date)
    row.removed_by, row.removed_at = user["email"], _now_iso()
    db.info.pop("_bonus_emails", None)
    _bonus_told(db, user, row, False)
    db.commit()
    return {"ok": True}


class MyTimecardNoteIn(BaseModel):
    date: str               # YYYY-MM-DD
    note: str = ""          # "" clears it


@router.put("/my-timecard-notes")
def set_my_timecard_note(body: MyTimecardNoteIn, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    """The employee's OWN note on one day of their timecard (Neil, Oct 12 -
    "Employee should have the ability to add a note"). It rides on the same
    row as the manager/HR note but is its own field: the manager sees both on
    the team card, the employee only ever sees theirs. Never changes hours."""
    em = user["email"].strip().lower()
    day = (body.date or "").strip()[:10]
    try:
        datetime.strptime(day, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "date must be YYYY-MM-DD")
    text = (body.note or "").strip()[:2000]
    rid = f"{em}|{day}"
    row = db.query(TimecardNote).filter(TimecardNote.id == rid).first()
    if not text:
        if row:
            if (row.note or "").strip():
                row.employee_note, row.employee_note_at = "", ""
            else:
                db.delete(row)
            db.commit()
        return {"date": day, "employeeNote": "", "employeeNoteAt": ""}
    now = _now_iso()
    if row is None:
        row = TimecardNote(id=rid, employee_email=em, date=day)
        db.add(row)
    row.employee_note, row.employee_note_at = text, now
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        row = db.query(TimecardNote).filter(TimecardNote.id == rid).first()
        row.employee_note, row.employee_note_at = text, now
        db.commit()
    return {"date": day, "employeeNote": text, "employeeNoteAt": now}


def _review_state(db: Session, email: str, start: str, user: dict, team: bool, card: dict | None = None) -> dict:
    """The review panel's state. `card`: the timecard this route just computed,
    so the "changed since you approved" days reuse it (no second computation)."""
    import timesheet_review
    try:
        return timesheet_review.state_for(db, email, start, user["email"], team, card=card)
    except Exception as e:   # the timecard must still load
        print(f"[timesheet-review] state failed for {email} {start}: {type(e).__name__}: {e}")
        return None


@router.get("/my-payroll")
def my_payroll(start: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The signed-in employee's own bi-weekly timecard. `start` = a pay-period
    start date (Sunday); omit for the current period. Returns the period bounds,
    per-day rows, weekly-OT split, pay, and the worked/break/idle composition."""
    # Default to the employee's LOCAL day, not the UTC one: on the last afternoon
    # of a period in California it is already the next period in UTC.
    anchor = start.strip() or _employee_today(db, user["email"])
    if _pay_type(db, user["email"]) == "fixed":
        card = _fixed_card(db, user["email"], anchor)
        card.update(_signoff_state(db, user["email"], card["periodStart"], card["periodEnd"]))
        card["review"] = _review_state(db, user["email"], card["periodStart"], user, team=False, card=card)
        # Only the employee's OWN notes - never the manager/HR note (Oct 12).
        card["notes"] = _timecard_notes(db, user["email"], card["periodStart"], card["periodEnd"], own=True)
        card["outMarks"] = time_off_marks.by_day(db, user["email"], card["periodStart"], card["periodEnd"])   # Did Not Show, Sick ...
        card["zoneKey"] = _employee_zone_key(db, user["email"])
        card.update(_invoice_keys(db, user["email"], card["periodStart"], card["periodEnd"]))
        if card.get("indiaPolicy"):
            # Whether Claim Extra Time is still open for this month (Oct 27 2026).
            from routers import extra_time
            card["extraTimeFiling"] = extra_time.filing_state(db, user["email"], card["periodStart"], card["periodEnd"])
        _card_record_batches(db, user, user["email"], card)   # the tag and reason, never the document
        card["name"] = _display_name(db, user["email"])   # the Time Sheet's header (Neil, 11/10/2026)
        return card
    p_start, p_end = _pay_period(anchor)
    card = _compute_timecard(db, user["email"], p_start, p_end)
    _card_record_batches(db, user, user["email"], card)   # the tag and reason, never the document
    # The CA meal check's flag ("Meal Missed") is for HR only - the employee
    # never sees it, not even in the response (Charmi, Oct 20). Premium pay
    # lines are their pay and stay.
    for _d in card.get("days") or []:
        _d.pop("meal", None)
    card.update(_signoff_state(db, user["email"], p_start, p_end))
    card["review"] = _review_state(db, user["email"], p_start, user, team=False, card=card)
    card["periodStart"], card["periodEnd"] = p_start, p_end
    card["periodDays"] = _PAYPERIOD_DAYS
    card["notes"] = _timecard_notes(db, user["email"], p_start, p_end, own=True)
    card["outMarks"] = time_off_marks.by_day(db, user["email"], p_start, p_end)   # Did Not Show, Sick ...
    card["zoneKey"] = _employee_zone_key(db, user["email"])
    card.update(_invoice_keys(db, user["email"], p_start, p_end))
    card["name"] = _display_name(db, user["email"])   # the Time Sheet's header (Neil, 11/10/2026)
    return card


class RateIn(BaseModel):
    email: str
    hourly_rate: Optional[float] = None
    overtime_rule: Optional[str] = None      # ca | federal | none (unchanged if omitted)
    pay_type: Optional[str] = None           # hourly | fixed
    currency: Optional[str] = None           # any ISO 4217 code (currency.py)
    monthly_salary: Optional[float] = None   # fixed pay: gross per month
    weekend_ot_amount: Optional[float] = None
    full_day_hours: Optional[float] = None
    # Ignored since Oct 2: the time-tracking exemption is set on the role in
    # Settings > Access. Kept so an old client sending it is not rejected.
    time_tracking_exempt: Optional[bool] = None


def _rate_dict(row) -> dict:
    """The compensation config, in the shape the wage editor loads and saves."""
    return {
        "hourlyRate": float(getattr(row, "hourly_rate", 0) or 0) if row else 0.0,
        "overtimeRule": (getattr(row, "overtime_rule", None) or "ca") if row else "ca",
        "payType": (getattr(row, "pay_type", None) or "hourly") if row else "hourly",
        "currency": (getattr(row, "currency", None) or "USD") if row else "USD",
        "monthlySalary": float(getattr(row, "monthly_salary", 0) or 0) if row else 0.0,
        # weekend_ot_amount stays on the table (never drop a column) but is no
        # longer read anywhere: weekend pay is calculated (A5, Charmi Sep 30).
        "fullDayHours": float(getattr(row, "full_day_hours", 8) or 8) if row else 8.0,
        "isSet": row is not None,
    }


# ── Pay history priced per day (Charmi, Sep 30) ───────────────────────────────
# PayrollRate is the CURRENT rate; payroll_rate_history holds every change with
# the day it took effect. The timecards price each day at the row in effect
# that day, so a raise effective 10/15 re-prices 10/15 onward and nothing
# before it. A finalized period still wins (its snapshot is authoritative).
def _rate_history(db: Session, email: str) -> list:
    """Every history row for one person, oldest first ('' = since always)."""
    rows = (db.query(PayrollRateHistory)
            .filter(PayrollRateHistory.employee_email == (email or "").lower())
            .all())
    return sorted(rows, key=lambda r: ((r.effective_date or ""), (r.created_at or "")))


def _rate_row_dict(r) -> dict:
    return {"payType": (r.pay_type or "hourly"), "hourlyRate": float(r.hourly_rate or 0),
            "monthlySalary": float(r.monthly_salary or 0), "currency": (r.currency or "USD"),
            "overtimeRule": (r.overtime_rule or "ca")}


def _rate_on(db: Session, email: str, day: str, hist: Optional[list] = None, rate_row=None) -> dict:
    """The pay in effect on `day` (YYYY-MM-DD): the latest history row whose
    effective date is on or before it. With no history at all the current
    PayrollRate stands for "since always" (the lazy backfill - the first dated
    change writes that row for real, see hr.ensure_rate_history). Pass `hist`
    from _rate_history to price many days without re-querying."""
    if hist is None:
        hist = _rate_history(db, email)
    if hist:
        pick = None
        for r in hist:
            if (r.effective_date or "") <= (day or ""):
                pick = r
            else:
                break
        return _rate_row_dict(pick or hist[0])
    if rate_row is None:
        rate_row = db.query(PayrollRate).filter(PayrollRate.employee_email == (email or "").lower()).first()
    d = _rate_dict(rate_row)
    return {k: d[k] for k in ("payType", "hourlyRate", "monthlySalary", "currency", "overtimeRule")}


def _rate_splits(days: list, rate_of: dict, key: str) -> list:
    """Contiguous runs of one rate across `days` (sorted) - what the card
    shows as "Through 10/14 at X · From 10/15 at Y". One run = no split."""
    runs = []
    for d in days:
        v = rate_of[d]
        if runs and runs[-1]["rate"] == v:
            runs[-1]["through"] = d
        else:
            runs.append({"from": d, "through": d, "rate": v})
    return [{"from": r["from"], "through": r["through"], key: r["rate"]} for r in runs]


@router.get("/payroll/rate")
def get_payroll_rate(email: str, user: dict = Depends(require_team_read),
                     db: Session = Depends(get_db)):
    """The current compensation config for one employee, so the wage editor can
    pre-fill. Same visibility as the timecard (which already exposes the rate)."""
    people_guard.refuse_acting(user, "Pay")
    _refuse_pay_export(db, user)
    em = email.strip().lower()
    scope = _visible_emails(db, user)
    if scope is not None and em not in scope:
        raise HTTPException(403, "Outside your team")
    return _rate_dict(db.query(PayrollRate).filter(PayrollRate.employee_email == em).first())


@router.put("/payroll/rate")
def set_payroll_rate(body: RateIn, user: dict = Depends(require_team_write),
                     _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")
    _refuse_pay_export(db, user)
    em = body.email.strip().lower()
    scope = _visible_emails(db, user)
    if scope is not None and em not in scope:
        raise HTTPException(403, "Outside your team")
    from own_pay import refuse_own_pay   # nobody sets their own rate (Oct 20)
    refuse_own_pay(db, user, em, min_level=4, module_id="hr", exclude_level=3)
    row = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
    if not row:
        row = PayrollRate(employee_email=em)
        db.add(row)
    if body.hourly_rate is not None:
        row.hourly_rate = max(0.0, float(body.hourly_rate or 0))
    if body.overtime_rule in ("ca", "federal", "none"):
        row.overtime_rule = body.overtime_rule
    if body.pay_type in ("hourly", "fixed"):
        row.pay_type = body.pay_type
    if is_currency(body.currency):
        row.currency = body.currency
    if body.monthly_salary is not None:
        row.monthly_salary = max(0.0, float(body.monthly_salary or 0))
    if body.weekend_ot_amount is not None:
        row.weekend_ot_amount = max(0.0, float(body.weekend_ot_amount or 0))
    if body.full_day_hours is not None:
        row.full_day_hours = max(1.0, float(body.full_day_hours or 8))
    row.updated_by = user["email"]
    row.updated_at = _now_iso()
    db.flush()                       # so the sync reads the just-updated rate
    sync_comp_from_rate(db, em)      # mirror pay amount/basis/currency into Pay & Benefits
    # Back-compat only (no UI calls this since Sep 30 - Pay & Benefits is the
    # one writer): a correction here has no effective date, so it corrects the
    # LATEST history row in place rather than opening a new dated period.
    hist = _rate_history(db, em)
    if hist:
        last = hist[-1]
        last.pay_type, last.hourly_rate = row.pay_type or "hourly", float(row.hourly_rate or 0)
        last.monthly_salary, last.currency = float(row.monthly_salary or 0), row.currency or "USD"
        last.overtime_rule = row.overtime_rule or "ca"
    db.commit()
    return {"ok": True, **_rate_dict(row)}


# App/window-activity read endpoints (/my-activity, /activity-day, /activity)
# removed with the desktop agent - the browser capture records screenshots and an
# idle signal, not per-app foreground logs. Idle now surfaces in the timesheet
# composition bar via TimeScreenshot.idle_sec.


def _signed_url(path: str, bucket: str = "", expires: int = 3600) -> str:
    try:
        r = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/sign/{bucket or _DOC_BUCKET}/{path}",
                       headers=_storage_headers(), json={"expiresIn": expires}, timeout=20)
        if r.is_success:
            return f"{_SUPABASE_URL}/storage/v1{r.json().get('signedURL', '')}"
    except Exception:
        pass
    return ""


# Reuse a signed screenshot URL across list calls instead of re-signing every
# time. A fresh signature per call changes the URL's query token, which busts the
# browser cache and RE-DOWNLOADS every (private, time-monitoring) frame each time a
# manager opens/re-opens/filters a day - a real egress driver. We reuse each URL
# for 50 min (signed for 60, so a cached one is always still valid) so the browser
# cache hits on re-open. Per-worker in-memory; a stale entry can at most outlive a
# mid-window access change by the TTL, already true of any signed URL.
_SHOT_URL_CACHE: dict = {}          # (bucket, path) -> (url, expires_at)
_SHOT_URL_TTL = 3000                # seconds to reuse a signed URL


def _signed_urls(paths: list, bucket: str = "") -> dict:
    """Bulk-sign ONE bucket's paths in a single Supabase call (path -> full URL),
    reusing recently-signed URLs from the cache so re-opening a gallery hits the
    browser cache instead of re-downloading the frames."""
    out = {}
    if not paths:
        return out
    bkt = bucket or _DOC_BUCKET
    now = datetime.now(timezone.utc)
    need = []
    for p in paths:
        c = _SHOT_URL_CACHE.get((bkt, p))
        if c and c[1] > now:
            out[p] = c[0]
        else:
            need.append(p)
    if need:
        try:
            r = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/sign/{bkt}",
                           headers=_storage_headers(),
                           json={"expiresIn": 3600, "paths": need}, timeout=30)
            if r.is_success:
                exp = now + timedelta(seconds=_SHOT_URL_TTL)
                for row in r.json():
                    if row.get("signedURL"):
                        url = f"{_SUPABASE_URL}/storage/v1{row['signedURL']}"
                        path = row.get("path", "")
                        out[path] = url
                        _SHOT_URL_CACHE[(bkt, path)] = (url, exp)
        except Exception:
            pass
    # Bound memory: drop expired entries once the cache grows large.
    if len(_SHOT_URL_CACHE) > 5000:
        for k in [k for k, v in _SHOT_URL_CACHE.items() if v[1] <= now]:
            _SHOT_URL_CACHE.pop(k, None)
    return out


def _sign_shot_rows(rows: list) -> dict:
    """Signed URLs for a set of TimeScreenshot rows, signing each against its OWN
    bucket - so a gallery spanning the hr-docs -> time-monitoring migration (some
    rows on each) resolves correctly. Paths carry a uuid so they never collide
    across buckets. One sign call per bucket (at most two)."""
    by_bucket = {}
    for s in rows:
        by_bucket.setdefault(s.bucket or _DOC_BUCKET, []).append(s.storage_path)
    urls = {}
    for bucket, paths in by_bucket.items():
        urls.update(_signed_urls(paths, bucket))
    return urls


# Desktop-agent installer hosting (/agent/download-url, /agent/upload-url,
# /agent/upload) removed - there is no desktop installer to host anymore.


@router.get("/screenshots")
def list_screenshots(date: str = "", email: str = "", device: str = "",
                     user: dict = Depends(require_tracking), db: Session = Depends(get_db)):
    """Admin gallery. Without an email: per-person counts for the day, plus the
    shared computers (no owner) with frames that day, by computer name. With an
    email: that person's frames; with a device: the shared PC's frames, each
    naming who it was. Signed URLs; limited to the people the caller may see,
    exactly as /team-screenshots is."""
    visible = _visible_emails(db, user)   # None = whole company (admin/HR grant)
    day = date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    q = db.query(TimeScreenshot).filter(TimeScreenshot.local_date == day)
    if visible is not None:
        if not visible:
            return {"date": day, "people": [], "computers": []}
        q = q.filter(TimeScreenshot.employee_email.in_(visible))
    names = {e.work_email: f"{e.first_name} {e.last_name}".strip()
             for e in db.query(NexusEmployee).all() if e.work_email}
    def _name(em):
        return names.get(em) or em.split("@")[0].replace(".", " ").title()
    # Shared = no owner, the Computers tab's rule.
    shared = {d.id: (d.device_name or d.label or "Shared Computer")
              for d in db.query(AgentDevice).filter(AgentDevice.employee_email == "").all()}
    if device:
        if device not in shared:
            raise HTTPException(404, "That shared computer was not found.")
        rows = q.filter(TimeScreenshot.device_id == device).order_by(TimeScreenshot.at).all()
        urls = _sign_shot_rows(rows)
        return {"date": day, "device": device, "name": shared[device], "shots": [
            {"id": s.id, "at": s.at, "idleSec": s.idle_sec or 0, "activeView": s.active_view or "",
             "email": s.employee_email, "who": _name(s.employee_email),
             "url": urls.get(s.storage_path, "")} for s in rows]}
    if not email:
        counts, pcs = {}, {}
        for s in q.all():
            counts[s.employee_email] = counts.get(s.employee_email, 0) + 1
            if s.device_id in shared:
                pc = pcs.setdefault(s.device_id, {"count": 0, "people": set()})
                pc["count"] += 1
                pc["people"].add(s.employee_email)
        return {"date": day,
                "people": [{"email": em, "name": _name(em), "count": n}
                           for em, n in sorted(counts.items())],
                "computers": sorted(
                    ({"id": i, "name": shared[i], "count": pc["count"], "people": len(pc["people"])}
                     for i, pc in pcs.items()), key=lambda c: c["name"].lower())}
    if visible is not None and email.strip().lower() not in visible:
        raise HTTPException(403, "That employee isn't on your team.")
    rows = q.filter(TimeScreenshot.employee_email == email.strip().lower()) \
            .order_by(TimeScreenshot.at).all()
    urls = _sign_shot_rows(rows)   # per-bucket signing (handles the migration in flight)
    return {"date": day, "email": email, "shots": [
        {"id": s.id, "at": s.at, "idleSec": s.idle_sec or 0, "activeView": s.active_view or "",
         "url": urls.get(s.storage_path, "")} for s in rows]}


@router.get("/team-screenshots")
def team_screenshots(date: str = "", email: str = "",
                     user: dict = Depends(require_tracking), db: Session = Depends(get_db)):
    """Screenshot gallery limited to the caller's visible team - same shape as
    /screenshots. Screenshots are Workforce Analytics' alone (Neil, 10/29/2026:
    "only those who should have access"): the Employee Tracking grant (or
    administrator), like /screenshots - no longer any manager or HR-viewer
    grant, which reached the whole company's frames through here. No screen
    calls it today."""
    visible = _visible_emails(db, user)   # None = whole company (admin/HR grant)
    day = date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    q = db.query(TimeScreenshot).filter(TimeScreenshot.local_date == day)
    if visible is not None:
        if not visible:
            return {"date": day, "people": []}
        q = q.filter(TimeScreenshot.employee_email.in_(visible))
    if not email:
        counts = {}
        for s in q.all():
            counts[s.employee_email] = counts.get(s.employee_email, 0) + 1
        names = {e.work_email: f"{e.first_name} {e.last_name}".strip()
                 for e in db.query(NexusEmployee).all() if e.work_email}
        return {"date": day, "people": [
            {"email": em, "name": names.get(em) or em.split("@")[0].replace(".", " ").title(), "count": n}
            for em, n in sorted(counts.items())]}
    tgt = email.strip().lower()
    if visible is not None and tgt not in visible:
        raise HTTPException(403, "That employee isn't on your team.")
    rows = q.filter(TimeScreenshot.employee_email == tgt).order_by(TimeScreenshot.at).all()
    urls = _sign_shot_rows(rows)   # per-bucket signing (handles the migration in flight)
    return {"date": day, "email": tgt, "shots": [
        {"id": s.id, "at": s.at, "idleSec": s.idle_sec or 0, "activeView": s.active_view or "",
         "url": urls.get(s.storage_path, "")} for s in rows]}


# ── Beginning-of-day message (server-side Teams delivery; see teams_post.py) ─

class BodIn(BaseModel):
    kind: Optional[str] = "bod"      # bod | eod
    message: str
    tasks: Optional[str] = ""
    team_id: Optional[str] = ""
    team_name: Optional[str] = ""
    channel_id: Optional[str] = ""
    channel_name: Optional[str] = ""
    # chat | channel (Oct 6). Older clients send nothing = chat, as before.
    target_type: Optional[str] = "chat"
    sent: Optional[bool] = False     # legacy clients: True = they posted client-side
    send_error: Optional[str] = ""
    tz_offset_min: Optional[int] = 0
    html: Optional[str] = ""         # composed Teams message -> server delivers it
    # Client-generated row id (uuid). Makes a re-send of the same message land
    # at most once, so the browser can retry a POST whose outcome it never saw
    # (network drop, 5xx) instead of dropping the message - see bodQueue.js.
    id: Optional[str] = ""
    # Schedule Punch Out (private, scheduled_punch_out.py): an EOD held until
    # this time, when it punches out and posts. '' = now, as always.
    schedule_out_at: Optional[str] = ""
    # Where the person is as they schedule it; the clock-out is stamped with it.
    lat: Optional[str] = ""
    lng: Optional[str] = ""
    accuracy_m: Optional[int] = 0
    location_off: Optional[bool] = False


_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def _where_label(geo: dict, ctx: dict) -> str:
    """Where-from tag beside the time in a BOD/EOD post (Pranshu, 10/14).
    Remote people read Remote wherever they are; Hybrid people read the site
    when they are inside one, else Remote (Neil, Oct 22). Otherwise it is the site
    only when it is one of the person's allowed sites ([] = any company
    site), else Off-Site Punch - stricter than the timecard on purpose.
    No fix / too rough to judge = no tag rather than a guess."""
    s = geo.get("geo_status")
    if ctx.get("hybrid"):
        return (geo.get("work_site_name") or "Remote") if s == "in_fence" else "Remote"
    if ctx.get("remote"):
        return "Remote"
    mine = ctx.get("mine") or set()
    if s == "in_fence" and (not mine or geo.get("work_site_id") in mine):
        return geo.get("work_site_name") or ""
    return "Off-Site Punch" if s in ("in_fence", "out_of_fence", "no_site") else ""


@router.get("/where")
def where_label(lat: str = "", lng: str = "", accuracy_m: int = 0, location_off: bool = False, request: Request = None,
                user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The BOD/EOD composer's location tag for the caller's current position.
    No position (Oct 20): "Location Off" when the browser blocks location,
    else "No Location" - the same words as the Time Sheet, never a blank."""
    ctx = _geo_context(db, user["email"])
    geo = (dict(_LOCATION_OFF) if location_off and not _has_coords(lat, lng)
           else _geofence(db, lat, lng, accuracy_m, ctx=ctx, ip=_client_meta(request)[0]))
    if not ctx.get("remote") and geo["geo_status"] in ("location_off", "no_location"):
        return {"label": _OFF_SITE_LABEL[geo["geo_status"]]}
    return {"label": _where_label(geo, ctx)}


def _day_report(db: Session, row, tz: int) -> None:
    # A real BOD/EOD (not the "already sent elsewhere" skip marker) tells the
    # manager in ONE day report per person, rewritten as the day goes (Neil,
    # Oct 14 2026): "Beginning of Day - Amy" with her message when she clocks
    # in, then the same notice becomes "End of Day - Amy" with both messages
    # when she clocks out - unread again, back at the top.
    if row.kind in ("bod", "eod") and row.message != "(sent outside Nexus)":
        emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == row.employee_email).first()
        if emp and emp.manager_email:
            name = f"{emp.first_name} {emp.last_name}".strip() or row.employee_email
            day = [r for r in (db.query(TimeBod)
                               .filter(TimeBod.employee_email == row.employee_email,
                                       TimeBod.local_date == row.local_date,
                                       TimeBod.kind.in_(("bod", "eod")))
                               .filter(TimeBod.id != row.id).all())
                   if (r.message or "") != "(sent outside Nexus)"] + [row]

            def _at(r):
                t = _parse_iso(r.created_at)
                return (t - timedelta(minutes=tz)).strftime("%I:%M %p").lstrip("0") if t else ""

            def _line(k, label):
                r = max((x for x in day if x.kind == k), key=lambda x: x.created_at or "", default=None)
                if not r:
                    return ""
                msg = " ".join((r.message or "").split())
                msg = msg if len(msg) <= 220 else msg[:217].rstrip() + "..."
                return f"{label}, {_at(r)}: {msg}" if msg else f"{label}, {_at(r)}"

            lines = [x for x in (_line("bod", "Beginning of Day"), _line("eod", "End of Day")) if x]
            stage = "End of Day" if any(x.kind == "eod" for x in day) else "Beginning of Day"
            from notify_rollup import upsert_rollup
            upsert_rollup(db, recipient=emp.manager_email, key=f"{row.employee_email}:{row.local_date}",
                          title=f"{stage} - {name}", line="\n".join(lines), replace=True,
                          action={"view": "hr", "sub": "hr-people"},
                          company=notification_company(db, emp.manager_email))


@router.post("/bod")
def record_bod(body: BodIn, request: Request = None,
               user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    now = _now_iso()
    kind = body.kind if body.kind in ("bod", "eod", "break", "break_end") else "bod"
    # Idempotent on the client's id: the same message re-sent after an unknown
    # outcome answers with the row that already exists rather than a second
    # row and a second Teams post (09/16/2026: Amy's and Vicki's BOD POSTs never
    # reached the server, the punch right after did, and the message was gone).
    row_id = (body.id or "").strip().lower()
    if row_id and _UUID_RE.match(row_id):
        dup = db.query(TimeBod).filter(TimeBod.id == row_id).first()
        if dup:
            if dup.employee_email != user["email"]:
                raise HTTPException(409, "That message id belongs to someone else")
            return {"ok": True, "id": dup.id, "sent": bool(dup.sent),
                    "queued": (not dup.sent) and bool(dup.channel_id and dup.html), "duplicate": True}
    else:
        row_id = str(uuid.uuid4())
    held_for = ""
    if (body.schedule_out_at or "").strip():
        held_for = scheduled_punch_out.check(db, user, body.schedule_out_at, kind)
    chan_id = (body.channel_id or "")[:120]
    chan_name = (body.channel_name or "")[:120]
    target_type = "channel" if (body.target_type or "") == "channel" else "chat"
    team_id, team_name = (body.team_id or "")[:120], (body.team_name or "")[:120]
    if target_type == "channel" and chan_id and not team_id:
        target_type, chan_id, chan_name = "chat", "", ""   # a channel without its team can't post - re-resolve
    # Server-side chat resolution fallback: if the client didn't hand us a chat
    # (its /my-chat lookup blipped - a real prod bug where the BOD then silently
    # posted nowhere), resolve the person's bound chat here so the post still
    # lands. Only for a genuine post, never the "already sent elsewhere" skip.
    if not chan_id and not body.sent:
        t = _resolve_group_target(db, user["email"])
        if t.get("id"):
            chan_id, chan_name = t["id"][:120], (t.get("name") or "")[:120]
            target_type = t["type"]
            team_id, team_name = (t.get("teamId") or "")[:120], (t.get("teamName") or "")[:120]
    # Filed under the WORKDAY it reports on (Oct 2, shift_day.py): the day of
    # the shift being worked, so a 2:30 AM End-of-day for a shift that began at
    # 6:30 PM lands on the evening's date, in any time zone. An EOD composed
    # just after the clock-out (an older client, or the gate's own retry)
    # still belongs to that shift. created_at keeps the real send time.
    workday = _shift_day(db, user["email"], now, body.tz_offset_min or 0,
                         grace_min=0 if kind == "bod" else 180)
    row = TimeBod(id=row_id, employee_email=user["email"],
                  kind=kind,
                  local_date=workday,
                  message=(body.message or "").strip()[:1000],
                  tasks=(body.tasks or "").strip()[:2000],
                  team_id=team_id, team_name=team_name,
                  channel_id=chan_id, channel_name=chan_name, target_type=target_type,
                  sent=1 if body.sent else 0,
                  # A stale "no chat" note from the client is wrong once we've resolved one.
                  send_error=("" if chan_id else (body.send_error or "")[:300]),
                  created_at=held_for or now, html=(body.html or "")[:8000], attempts=0, last_try_at="",
                  scheduled_out=held_for,
                  scheduled_meta=scheduled_punch_out.meta(body, *_client_meta(request)) if held_for else "")
    db.add(row)
    # A held (scheduled) End of Day tells the manager when it is released.
    if not held_for:
        _day_report(db, row, body.tz_offset_min or 0)
    db.commit()
    # One inline delivery attempt so the common case lands in Teams before the
    # toast shows. Sync endpoint = FastAPI threadpool, so blocking HTTP is fine
    # here. Anything that fails stays queued - teams_post_loop retries until it
    # delivers; the punch itself committed above regardless.
    if (not row.sent) and row.channel_id and row.html and not held_for:
        try:
            import teams_post
            teams_post.deliver_row(db, row)
        except Exception:
            pass   # queued; the sweep owns it now
    queued = (not row.sent) and bool(row.channel_id and row.html)
    # The team's first BOD of the day brings the "Out today" post with it
    # (Neil, 10/08; off_today.py) - who on this chat/channel is on approved
    # time off. Same person, same destination, same delivery queue. A failure
    # here is its own: the BOD above has already committed.
    if kind == "bod" and row.channel_id and row.message != "(sent outside Nexus)":
        try:
            import off_today
            off_today.maybe_post(db, row)
        except Exception as e:
            print(f"[off-today] skipped for {row.channel_id[:12]}: {e}")
    return {"ok": True, "id": row.id, "sent": bool(row.sent), "queued": queued, "scheduledOut": held_for}


@router.delete("/scheduled-out")
def cancel_scheduled_out(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Cancel the caller's held punch out and its End of Day message (private,
    scheduled_punch_out.py). The conditional delete loses to a release
    already under way, which then answers 409."""
    if not scheduled_punch_out.may_use(user):
        raise HTTPException(404, "Not Found")
    row = scheduled_punch_out.held(db, user["email"])
    if not row:
        raise HTTPException(404, "Nothing is scheduled.")
    n = (db.query(TimeBod).filter(TimeBod.id == row.id, TimeBod.scheduled_out == row.scheduled_out)
         .delete(synchronize_session=False))
    db.commit()
    if not n:
        raise HTTPException(409, "It has already gone out.")
    return {"ok": True}


@router.get("/my-chats")
def my_chats(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's Teams chats, listed SERVER-SIDE through the same delegated
    Graph token the BOD/EOD delivery queue uses (bff_session.graph_token_for_
    email redeems the session's refresh token for Chat.ReadBasic). The shift-
    group binding picker used to do this in the browser with MSAL (silent ->
    popup) and swallowed the reason when that failed - popup blocked, stale
    MSAL cache, iframe timeout - so on prod the picker just said "Could not
    load your Teams chats" (08/19). A person who can log in has a session RT
    the server can redeem; no browser token dance, no prompt. Returns
    {"chats": [...], "reason": ""} - reason set (and chats empty) when no
    token can be minted, so the client can fall back to MSAL and say why.
    Sync def: outbound HTTP stays off the event loop."""
    import bff_session
    email = (user.get("email") or "").lower()
    tok = ""
    try:
        tok = bff_session.graph_token_for_email(db, email)
    except Exception as e:  # noqa: BLE001 - a failed mint is a reason, not a 500
        return {"chats": [], "reason": f"could not mint a Graph token from your session ({type(e).__name__})"}
    if not tok:
        return {"chats": [], "reason": "no server-side Graph session (cookie login missing or consent revoked)"}
    try:
        r = httpx.get(f"https://graph.microsoft.com/v1.0/me/chats?$expand=members&$top=50",
                      headers={"Authorization": f"Bearer {tok}"}, timeout=15)
    except Exception as e:  # noqa: BLE001
        return {"chats": [], "reason": f"Graph unreachable ({type(e).__name__})"}
    if r.status_code >= 400:
        return {"chats": [], "reason": f"Graph {r.status_code}: {r.text[:160]}"}
    me_id = ""
    try:
        me = httpx.get("https://graph.microsoft.com/v1.0/me?$select=id",
                       headers={"Authorization": f"Bearer {tok}"}, timeout=10)
        me_id = (me.json() or {}).get("id", "") if me.status_code < 400 else ""
    except Exception:  # noqa: BLE001
        pass
    out = []
    for c in (r.json() or {}).get("value", []):
        others = [m.get("displayName") for m in (c.get("members") or [])
                  if m.get("userId") and m.get("userId") != me_id and m.get("displayName")]
        name = c.get("topic") or (", ".join(others) if others else
                                  ("Direct chat" if c.get("chatType") == "oneOnOne" else "Group chat"))
        out.append({"id": c.get("id"), "chatType": c.get("chatType"), "name": name})
    out.sort(key=lambda x: 0 if x["chatType"] == "group" else 1)
    return {"chats": out, "reason": ""}


@router.get("/my-channels")
def my_channels(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's Teams channels - every channel of every team they belong
    to - for binding a group's BOD/EOD to a channel (Pranshu, 10/06). Listed
    SERVER-SIDE with the channel token (bff_session.GRAPH_CHANNEL_SCOPES), the
    same way /my-chats lists chats. {"channels": [...], "reason": ""}; reason
    set when no token can be minted (usually: admin consent for the channel
    permissions not granted yet) so the client can fall back to MSAL and say
    why. Sync def: outbound HTTP stays off the event loop."""
    import bff_session
    email = (user.get("email") or "").lower()
    try:
        tok = bff_session.graph_token_for_email(db, email, bff_session.GRAPH_CHANNEL_SCOPES)
    except Exception as e:  # noqa: BLE001 - a failed mint is a reason, not a 500
        return {"channels": [], "reason": f"could not mint a Graph channel token from your session ({type(e).__name__})"}
    if not tok:
        return {"channels": [], "reason": "no channel permission yet - an admin must consent to ChannelMessage.Send, "
                                          "Team.ReadBasic.All and Channel.ReadBasic.All"}
    hdr = {"Authorization": f"Bearer {tok}"}
    try:
        r = httpx.get("https://graph.microsoft.com/v1.0/me/joinedTeams?$select=id,displayName", headers=hdr, timeout=15)
    except Exception as e:  # noqa: BLE001
        return {"channels": [], "reason": f"Graph unreachable ({type(e).__name__})"}
    if r.status_code >= 400:
        return {"channels": [], "reason": f"Graph {r.status_code}: {r.text[:160]}"}
    out = []
    teams = sorted((r.json() or {}).get("value", []), key=lambda t: (t.get("displayName") or "").lower())[:60]
    for t in teams:
        try:
            c = httpx.get(f"https://graph.microsoft.com/v1.0/teams/{t['id']}/channels"
                          "?$select=id,displayName,membershipType", headers=hdr, timeout=15)
        except Exception:  # noqa: BLE001 - one team failing never hides the rest
            continue
        if c.status_code >= 400:
            continue
        chans = sorted((c.json() or {}).get("value", []),
                       key=lambda x: (x.get("displayName") != "General", (x.get("displayName") or "").lower()))
        for ch in chans:
            out.append({"teamId": t["id"], "teamName": t.get("displayName") or "Team",
                        "channelId": ch.get("id"), "channelName": ch.get("displayName") or "Channel",
                        "membershipType": ch.get("membershipType") or "standard"})
    return {"channels": out, "reason": ""}


@router.get("/bod/last")
def last_bod(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The employee's previous BOD post - prefills the channel picker."""
    row = (db.query(TimeBod).filter(TimeBod.employee_email == user["email"])
           .order_by(TimeBod.created_at.desc()).first())
    if not row:
        return None
    return {"teamId": row.team_id, "teamName": row.team_name,
            "channelId": row.channel_id, "channelName": row.channel_name,
            "targetType": getattr(row, "target_type", "") or "chat"}


# Sensible starters used until a person has posted their first BOD/EOD, after
# which their own last message becomes the template (industry-standard: the app
# remembers your standup format so you only tweak it each day).
_BOD_DEFAULTS = {
    "bod": {"message": "Good morning! Starting my day.",
            "tasks": ""},
    "eod": {"message": "Wrapping up for the day - here's what I worked on.",
            "tasks": ""},
}


@router.get("/bod/template")
def bod_template(kind: str = "bod", user: dict = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    """Pre-fill text for the BOD/EOD composer: the employee's most recent post
    of this kind (their evolving personal template), or a starter default."""
    k = kind if kind in ("bod", "eod") else "bod"
    # Exclude the "already sent elsewhere" skip marker - it's a bookkeeping row,
    # not something to pre-fill back into the composer.
    row = (db.query(TimeBod)
           .filter(TimeBod.employee_email == user["email"], TimeBod.kind == k,
                   TimeBod.message != "(sent outside Nexus)")
           .order_by(TimeBod.created_at.desc()).first())
    if row and (row.message or row.tasks):
        return {"message": row.message or "", "tasks": row.tasks or "",
                "fromHistory": True}
    d = _BOD_DEFAULTS.get(k, _BOD_DEFAULTS["bod"])
    return {"message": d["message"], "tasks": d["tasks"], "fromHistory": False}


@router.get("/bod/day")
def bod_for_day(email: str, date: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """One day's Work Log for the timesheet drawer: that day's BOD/EOD plus the
    actual punch in/out time. Self always allowed (like viewing your own
    timecard); anyone else requires the same team-visibility a timesheet
    review already needs - a level-3+ manager sees only their direct reports,
    a level-4+/HR-module holder sees everyone, a plain employee sees no one."""
    target = (email or "").strip().lower()
    if not target or not date:
        raise HTTPException(400, "email and date are required")
    if target != user["email"]:
        visible = _visible_emails(db, user)
        if visible is not None and target not in visible:
            raise HTTPException(403, "You don't have time sheet access to that person.")

    rows = (db.query(TimeBod)
            .filter(TimeBod.employee_email == target, TimeBod.local_date == date,
                    TimeBod.kind.in_(("bod", "eod")), TimeBod.message != "(sent outside Nexus)")
            .order_by(TimeBod.created_at.desc()).all())
    # The latest of each when a day holds two (a re-send) - deterministic, not
    # whichever row the database happened to return first.
    bod = next((r for r in rows if r.kind == "bod"), None)
    eod = next((r for r in rows if r.kind == "eod"), None)

    # The workday's own shift: its clock-in, and the clock-out that closed it
    # even when that came after midnight (the next calendar day is fetched for
    # it). A clock-out early on `date` that closed the PREVIOUS evening's shift
    # belongs to that day, not this one.
    try:
        _d = datetime.strptime(date, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "date must be YYYY-MM-DD")
    _prev = (_d - timedelta(days=1)).strftime("%Y-%m-%d")
    _next = (_d + timedelta(days=1)).strftime("%Y-%m-%d")
    punches = (db.query(TimePunch)
               .filter(TimePunch.employee_email == target, TimePunch.local_date >= _prev,
                       TimePunch.local_date <= _next,
                       TimePunch.voided == 0, TimePunch.kind.in_(("in", "out")))
               .order_by(TimePunch.at.asc()).all())
    _b = _shift_bounds_by_day(punches).get(date) or {}
    punch_in_at = _b.get("first_in", "")
    punch_out_at = _b.get("last_out", "")

    def ser(r):
        return {"message": r.message or "", "tasks": r.tasks or ""} if r else None

    return {"email": target, "date": date, "bod": ser(bod), "eod": ser(eod),
            "punchInAt": punch_in_at, "punchOutAt": punch_out_at,
            # The punching device's UTC offsets: shown on the employee's clock.
            "punchInTz": _b.get("in_tz") if punch_in_at else None,
            "punchOutTz": _b.get("out_tz") if punch_out_at else None}


# ── Time off (leave requests inside the Time module) ─────────────────────────

# "1/2 Day" is built in (Oct 2): 34 PROD rows carried it from Teams and no
# list offered it. Type names compare case-insensitively (_check_timeoff_type).
# "unpaid" left the list on Oct 12 2026 (Neil: Personal is unpaid anyway);
# requests already filed under it keep the type and still display it.
TIMEOFF_TYPES = ("vacation", "sick", "personal", "other", "1/2 Day")
_TIMEOFF_REASONS_KEY = "timeoff_custom_reasons"
_TIMEOFF_REASONS_MAX = 20


# The reasons Greens Global had in Teams Shifts that the built-in five do not
# cover (Vacation and Sick are already there). They are the list until
# someone saves their own in shift settings; after that the saved list is the
# list, an empty one included.
_TIMEOFF_DEFAULT_REASONS = ("Approved Time Off", "Off", "Holiday", "Parental Leave", "Closed",
                            "Medical Appointment", "Work From Home", "Requested Off")


def _timeoff_reasons_saved(db: Session, company_id: str = ""):
    """The list saved for the tenant ('' company) or a company's own, or None
    when nothing is saved under that key."""
    row = db.get(NexusSetting, scoped_settings.key_for(_TIMEOFF_REASONS_KEY, company_id))
    if row is None:
        return None
    try:
        v = json.loads(row.value) if row.value else []
    except (TypeError, ValueError):
        return []
    return [str(x) for x in v if str(x).strip()] if isinstance(v, list) else []


def _custom_timeoff_types(db: Session, company_id: str = "") -> list:
    """Admin-added time-off reasons (Sep 29, Teams parity), e.g. "Jury Duty".
    Stored as the label itself. Per company since Oct 23: a company's own
    list wins over the tenant's, and the built-in defaults stand until
    someone saves either. Payroll's leave pay classes come from punch job
    categories (_leave_class), not from this type, so a new reason never
    changes pay."""
    if company_id:
        own = _timeoff_reasons_saved(db, company_id)
        if own is not None:
            return own
    tenant = _timeoff_reasons_saved(db)
    return list(_TIMEOFF_DEFAULT_REASONS) if tenant is None else tenant


# The employee request form's fixed list (Neil, Oct 1): Personal, Sick,
# Vacation and Medical Appointment. The first three are built in;
# Medical Appointment is accepted here too, so the form keeps working when an
# admin's saved reason list leaves it out.
_REQUEST_FORM_TYPES = ("Medical Appointment",)


def _check_timeoff_type(db: Session, t: str, email: str = "") -> None:
    """`email`: the person the request is for - their company's reasons."""
    allowed = TIMEOFF_TYPES + _REQUEST_FORM_TYPES + tuple(_custom_timeoff_types(db, _company_of(db, email)))
    if (t or "").strip().lower() not in {x.lower() for x in allowed}:
        raise HTTPException(400, f"type must be one of {allowed}")


def _timeoff_overlaps(db: Session, email: str, start_date: str, end_date: str, st: str = "", et: str = "",
                      exclude_id: str = "") -> bool:
    """Is there a pending / approved request of this person's on these dates
    already (Oct 2, B2-14)? Two part-day requests on one day collide only
    when their hours do."""
    q = (db.query(TimeOffRequest)
         .filter(TimeOffRequest.employee_email == email, TimeOffRequest.status.in_(["pending", "approved"]),
                 TimeOffRequest.start_date <= end_date, TimeOffRequest.end_date >= start_date))
    if exclude_id:
        q = q.filter(TimeOffRequest.id != exclude_id)
    for r in q.all():
        rs, re_ = getattr(r, "start_time", "") or "", getattr(r, "end_time", "") or ""
        if st and et and rs and re_ and r.start_date == r.end_date == start_date == end_date:
            if rs < et and st < re_:
                return True
            continue
        return True
    return False


def _check_timeoff_overlap(db: Session, email: str, start_date: str, end_date: str, st: str, et: str) -> None:
    if _timeoff_overlaps(db, email, start_date, end_date, st, et):
        raise HTTPException(409, "A request for those days is already pending/approved")


def _timeoff_requests_on(db: Session, email: str = "") -> bool:
    """With an email, that person's company settings decide (Phase 0)."""
    from routers.shift_requests import get_settings as _sr_settings, settings_for as _sr_settings_for
    cfg = _sr_settings_for(db, email) if email else _sr_settings(db)
    return bool(cfg.get("timeOffRequests", True))


def _reasons_company(db: Session, company: str, user: dict) -> str:
    """Whose reasons a /timeoff/types call means: a company id, 'default'
    for the tenant list (Settings at Every company), or nothing for the
    caller's own company (the request form)."""
    if company == "default":
        return ""
    if company:
        return _pay_company(db, company, user)
    return _company_of(db, user.get("email") or "")


@router.get("/timeoff/types")
def timeoff_types(company: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import bereavement
    cid = _reasons_company(db, company, user)
    return {"builtIn": list(TIMEOFF_TYPES), "custom": _custom_timeoff_types(db, cid),
            "hasOverride": bool(cid) and _timeoff_reasons_saved(db, cid) is not None,
            "requestsOn": _timeoff_requests_on(db, user.get("email") or ""),
            # The caller's own California protected leave (Neil, 12/03/2026).
            **bereavement.form_payload(db, user.get("email") or "")}


class TimeOffTypesIn(BaseModel):
    custom: List[str] = []
    reset: bool = False   # a company: drop its own list and follow the default


@router.put("/timeoff/types")
def save_timeoff_types(body: TimeOffTypesIn, company: str = "", user: dict = Depends(require_team_write),
                       db: Session = Depends(get_db)):
    """Replace the custom time-off reasons - the default for every company,
    or one company's own (?company=). Removing one leaves existing requests
    of that type as they are."""
    cid = "" if company in ("", "default") else _pay_company(db, company, user)
    if cid:
        _require_company_manage(user, db, cid, "time-off reasons")
    else:
        _require_unscoped_team(user, db)   # company-wide, like the other shift switches
    if body.reset and cid:
        scoped_settings.reset(db, _TIMEOFF_REASONS_KEY, cid)
        db.commit()
        return {"builtIn": list(TIMEOFF_TYPES), "custom": _custom_timeoff_types(db, cid), "hasOverride": False,
                "requestsOn": _timeoff_requests_on(db)}
    out, seen = [], set(TIMEOFF_TYPES)
    for v in body.custom:
        label = " ".join(str(v or "").split())[:40]
        if label and label.lower() not in seen:
            seen.add(label.lower())
            out.append(label)
    if len(out) > _TIMEOFF_REASONS_MAX:
        raise HTTPException(400, f"Add at most {_TIMEOFF_REASONS_MAX} reasons.")
    _key = scoped_settings.key_for(_TIMEOFF_REASONS_KEY, cid)
    row = db.query(NexusSetting).filter(NexusSetting.key == _key).first()
    if not row:
        row = NexusSetting(key=_key)
        db.add(row)
    row.value = json.dumps(out)
    row.updated_by = user["email"]
    row.updated_at = _now_iso()
    db.commit()
    return {"builtIn": list(TIMEOFF_TYPES), "custom": out, "hasOverride": bool(cid), "requestsOn": _timeoff_requests_on(db)}


# ── Confidential time off (Neil, Sep 29) ─────────────────────────────────────
# "make a personal leave confidential where it doesn't show the reason
# publicly, but it would show to the manager or the approver only." Any type
# can be confidential. Sep 30 (Neil): others still see the TYPE ("Time off -
# Medical") - confidential hides the note and the decision note, which is
# where the private detail lives ("cancer treatment"). Everyone else sees that
# the person is out, when, and what kind of time off.
REDACTED_TYPE = "time off"


def _is_confidential(r) -> bool:
    return bool(getattr(r, "confidential", 0))


# Principals decide their own time off (Neil, 11/07/2026: "a managing
# principal, a principal, and the founding principal are people that can
# approve their own time off by default, with a backup being HR" - this
# overrides the 09/30 "nobody approves their own" rule for these titles
# only). Their usual approver (the manager, else the company's HR contact,
# else the administrators) can still decide it as the backup.
SELF_APPROVING_TITLES = {"managing principal", "principal", "founding principal"}


def _self_approves(emp) -> bool:
    return ((getattr(emp, "job_title", "") or "").strip().lower() in SELF_APPROVING_TITLES) if emp else False


class _TimeoffPrivacy:
    """Who may read a confidential request, for ONE caller - built once per
    request so a 300-row list costs one employee load, not 300.

    Viewers: the requester; the request's approvers; and whoever recorded the
    decision (`approver`). Approvers: the employee's direct manager; with no
    manager on file, their company's HR contact (People -> Companies, the same
    person _team_alert_recipients names); with neither, the administrators.
    Only approvers may decide a confidential request, and nobody decides their
    own. Filing on someone's behalf or copying a schedule does NOT make you a
    viewer - that would leak it to every scheduler who copies a week."""

    def __init__(self, db: Session, viewer_email: str, user: dict | None = None):
        self.db = db
        self.viewer = (viewer_email or "").strip().lower()
        # The request's user, given by the Time Off LIST only: there canDecide
        # also needs the decision routes' gate (may_write). The decision
        # routes are gated by their own dependency and pass none.
        self._user = user
        self._emps = None
        self._approvers = {}
        self._stand_ins = {}
        self._any_deleg = None
        self._hr = {}
        self._write = None
        self._recommend_memo = None

    def recommend_memo(self):
        """One timeoff_recommend.Memo for every row this viewer is shown -
        the settings per company, the policies and each person's balances
        are read once per list, not once per pending row (11/02/2026)."""
        if self._recommend_memo is None:
            import timeoff_recommend
            self._recommend_memo = timeoff_recommend.Memo(self.db, emp_lookup=self._emp)
        return self._recommend_memo

    def _emp(self, email: str):
        if self._emps is None:
            self._emps = {(e.work_email or "").strip().lower(): e
                          for e in self.db.query(NexusEmployee).all() if e.work_email}
        return self._emps.get(email)

    def approvers(self, employee_email: str) -> list:
        em = (employee_email or "").strip().lower()
        if em in self._approvers:
            return self._approvers[em]
        from models import HrEntity
        emp = self._emp(em)
        mgr = ((emp.manager_email if emp else "") or "").strip().lower()
        out = []
        if mgr and mgr != em:
            out = [mgr]
        else:
            company = ((getattr(emp, "company", "") if emp else "") or "")
            ent = self.db.query(HrEntity).filter(HrEntity.id == company).first() if company else None
            hr = ((ent.hr_contact_email if ent else "") or "").strip().lower()
            if hr and hr != em:
                out = [hr]
            else:
                out = sorted({(r.email or "").strip().lower() for r in self.db.query(NexusRole)
                              .filter(NexusRole.role.in_(["administrator", "owner"])).all()
                              if r.email and (r.email or "").strip().lower() != em})
        self._approvers[em] = out
        return out

    def stand_ins(self, employee_email: str) -> list:
        """The live stand-ins of this person's approvers (approver
        delegation, Oct 17). Kept apart from approvers(): a stand-in DECIDES
        a confidential request like the approver, but READS one only while
        it is pending, or once they decided it themselves - never the
        person's confidential history. Looked up once per request."""
        em = (employee_email or "").strip().lower()
        if em in self._stand_ins:
            return self._stand_ins[em]
        import approval_delegation
        if self._any_deleg is None:
            self._any_deleg = approval_delegation.any_live(self.db)
        base = self.approvers(em)
        out = ([dl for dl, _dg in approval_delegation.stand_ins(self.db, em, base) if dl not in base]
               if self._any_deleg and base else [])
        self._stand_ins[em] = out
        return out

    def is_hr_for(self, employee_email: str) -> bool:
        """HR for this person - the ONE scoped HR rule (hr_access.is_hr_for:
        the company's HR contact, or an administrator / Full HR grant whose
        People scope covers the person's company; never the manager tier's
        own-team view) - the second level of Second Approval By HR. Never for
        their own request."""
        em = (employee_email or "").strip().lower()
        if em not in self._hr:
            import hr_access
            self._hr[em] = bool(self.viewer) and hr_access.is_hr_for(self.db, self.viewer, em)
        return self._hr[em]

    def can_see(self, r) -> bool:
        if not _is_confidential(r):
            return True
        em = (r.employee_email or "").strip().lower()
        if not self.viewer:
            return False
        if (self.viewer == em or self.viewer in self.approvers(em)
                or self.viewer == (r.approver or "").strip().lower()
                or self.viewer == (getattr(r, "first_approver", "") or "").strip().lower()):
            return True
        if _awaiting_hr(r) and self.is_hr_for(em):
            return True        # HR decides it now, so HR reads why
        return r.status == "pending" and not _awaiting_hr(r) and self.viewer in self.stand_ins(em)

    def can_decide(self, r) -> bool:
        em = (r.employee_email or "").strip().lower()
        if not self.viewer:
            return False
        if self.viewer == em:
            # Only a principal, and only the first level - HR's second
            # approval stays HR's.
            return not _awaiting_hr(r) and _self_approves(self._emp(em))
        if _awaiting_hr(r):
            # The manager's level is done: only HR decides now, and never the
            # person who approved the first level.
            return (self.is_hr_for(em)
                    and self.viewer != (getattr(r, "first_approver", "") or "").strip().lower())
        if (getattr(r, "leave_kind", "") or "") and r.status == "pending" and self.is_hr_for(em):
            return True        # HR decides Bereavement / Reproductive Loss too (bereavement.py)
        if not self.may_write():
            # Seeing a request is not deciding it (Neil, 12/02/2026: an HR
            # Viewer grant showed Approve on people the server then refused).
            return False
        return (not _is_confidential(r) or self.viewer in self.approvers(em)
                or self.viewer in self.stand_ins(em))

    def may_write(self) -> bool:
        """The decision routes' own gate (require_approval_write: the
        request's level at Manager and up, or an HR Editor grant), read once
        per request. Without the request's user it is not asked here."""
        if self._user is None:
            return True
        if self._write is None:
            from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level
            self._write = bool(self.viewer) and (
                int(self._user.get("level") or 0) >= _LEVELS["manager"]
                or _module_level(self.viewer, "hr", self.db) >= _MODULE_LEVEL_RANK["editor"])
        return self._write

    def reviewer_names(self, r) -> str:
        """Who decides it, for the "only X can decide this" line."""
        names = []
        for e in self.approvers(r.employee_email):
            emp = self._emp(e)
            n = f"{emp.first_name or ''} {emp.last_name or ''}".strip() if emp else ""
            names.append(n or e.split("@")[0].replace(".", " ").title())
        return ", ".join(names[:3]) + (" and others" if len(names) > 3 else "")


def _awaiting_hr(r) -> bool:
    """A request the manager approved that now waits for HR (Second Approval
    By HR). Still status 'pending': nothing counts it as approved yet."""
    return getattr(r, "status", "") == "pending" and (getattr(r, "approval_stage", "") or "") == "hr"


def _ser_timeoff(r: TimeOffRequest, names: dict = None, priv: "_TimeoffPrivacy" = None) -> dict:
    out = {"id": r.id, "email": r.employee_email,
           "name": (names or {}).get(r.employee_email, ""),
           "type": r.type, "startDate": r.start_date, "endDate": r.end_date,
           "startTime": getattr(r, "start_time", "") or "",
           "endTime": getattr(r, "end_time", "") or "",
           "note": r.note or "", "status": r.status, "approver": r.approver or "",
           "approverName": (names or {}).get(r.approver or "", ""),
           "decidedAt": r.decided_at or "", "decideNote": r.decide_note or "",
           "createdAt": r.created_at,
           "requestedBy": getattr(r, "requested_by", "") or "",
           "requestedByName": (names or {}).get(getattr(r, "requested_by", "") or "", ""),
           "confidential": _is_confidential(r), "redacted": False,
           # Second Approval By HR (Oct 27 2026): whose turn it is, and the
           # manager's first-level approval once given.
           "stage": getattr(r, "approval_stage", "") or "",
           "awaitingHr": _awaiting_hr(r),
           "statusLabel": "Awaiting HR Approval" if _awaiting_hr(r) else (r.status or "").title(),
           "firstApprover": getattr(r, "first_approver", "") or "",
           "firstApproverName": (names or {}).get(getattr(r, "first_approver", "") or "", ""),
           "firstDecidedAt": getattr(r, "first_decided_at", "") or "",
           "firstNote": getattr(r, "first_note", "") or ""}
    if priv is not None:
        out["canDecide"] = priv.can_decide(r)
        if out["canDecide"] and r.status == "pending":
            # Time-off recommendation (Neil, 11/02/2026): "Recommended:
            # Approve" / "Check First" with reasons, for the DECIDER only -
            # a hint beside the buttons, never a decision (timeoff_recommend).
            import timeoff_recommend
            rec = timeoff_recommend.for_decider(priv.db, r, priv.recommend_memo()) if getattr(priv, "hints", True) else None
            if rec:
                out["recommendation"] = rec
            if getattr(priv, "hints", True):
                import ca_vacation_flow
                out["asksWorkNeeds"] = ca_vacation_flow.asks_work_needs(priv.db, r)
        # Who decides it, whenever the viewer cannot: a confidential request,
        # or the viewer's own (nobody approves their own time off - Visesh,
        # 09/30: "no approval or decline for me"; the approvers are named).
        if _awaiting_hr(r):
            out["reviewer"] = "HR"
        elif _is_confidential(r) or not out["canDecide"]:
            out["reviewer"] = priv.reviewer_names(r)
        if priv.viewer and priv.viewer == (r.employee_email or "").strip().lower():
            out["own"] = True
        if not priv.can_see(r):
            out.update(note="", decideNote="", firstNote="", redacted=True)
        else:
            import leave_balances
            out["payLine"] = leave_balances.split_words(leave_balances.split_of(r))
        import bereavement
        kind = getattr(r, "leave_kind", "") or ""
        em = (r.employee_email or "").strip().lower()
        hr = bool(kind) and priv.viewer != em and priv.is_hr_for(em)
        # Not one key of a medical mark for a viewer who may not read it.
        if kind and (kind != bereavement.FAMILY_MEDICAL or hr or priv.can_see(r)):
            # California protected leave (bereavement.py): the relative, the
            # day of the loss and the reasons only for who may read it.
            out.update(bereavement.serialize(r, priv.can_see(r) or hr, hr))
            out["canRefuse"] = bool(out.get("canDecide")) and bereavement.may_refuse(priv.db, r, priv.viewer)
            out["canAskProof"] = (hr and r.leave_kind == bereavement.BEREAVEMENT and r.status in ("pending", "approved")
                                  and not (r.proof_asked_at or ""))
            out["canMarkProof"] = hr and bool(r.proof_asked_at or "") and not (r.proof_received_at or "")
    elif (getattr(r, "leave_kind", "") or "") not in ("", "family_medical"):
        out.update(leaveKind=r.leave_kind, protected=bool(r.protected))
    if out.get("protected") and r.status == "approved":
        out["statusLabel"] = "Acknowledged"     # protected leave is acknowledged, not approved
    return out


def _us_day(iso: str) -> str:
    """'2026-10-03' -> '10/03/2026' (US dates in notifications, per CLAUDE.md)."""
    try:
        return datetime.strptime((iso or "")[:10], "%Y-%m-%d").strftime("%m/%d/%Y")
    except ValueError:
        return iso or ""


def _us_time(utc_iso: str, tz_offset_min: int) -> str:
    """A UTC punch time as the employee's own wall clock, '1:20 PM' - the
    device's offset, the same way _local_date dates it."""
    dt = _parse_iso(utc_iso)
    if not dt:
        return ""
    local = dt - timedelta(minutes=tz_offset_min or 0)
    return local.strftime("%I:%M %p").lstrip("0")


def _us_span(a: str, b: str) -> str:
    """'10/03/2026 - 10/06/2026', or one date when they are the same day."""
    return _us_day(a) if (a or "")[:10] == (b or "")[:10] else f"{_us_day(a)} - {_us_day(b)}"


def _hhmm12(v: str) -> str:
    """'14:30' -> '2:30 PM' (US 12-hour display per app-wide convention)."""
    try:
        return datetime.strptime(v, "%H:%M").strftime("%I:%M %p").lstrip("0")
    except (TypeError, ValueError):
        return v or ""


def _timeoff_times(body) -> tuple:
    """Validated (start_time, end_time) for a partial-day request (Charmi, Aug 21:
    an hour or two for a doctor's appointment). Both empty = full day(s); times
    are HH:MM, only allowed on a single-day request, and must be in order."""
    st = (getattr(body, "start_time", "") or "").strip()
    et = (getattr(body, "end_time", "") or "").strip()
    if not st and not et:
        return "", ""
    if not (st and et):
        raise HTTPException(400, "Set both the start and end times, or leave both empty for a full day.")
    _check_hhmm(st, et)
    if body.start_date != body.end_date:
        raise HTTPException(400, "Partial-day time off must start and end on the same day.")
    if et <= st:
        raise HTTPException(400, "The end time must be after the start time.")
    return st, et


def _timeoff_window(st: str, et: str) -> str:
    return f" ({_hhmm12(st)} - {_hhmm12(et)})" if st and et else ""


def _bell_reason(r) -> str:
    """" Reason: ..." for a shared bell, so the approver sees why before they
    open it - never for a confidential request, whose reason is not shared."""
    why = " ".join((r.note or "").split())
    if not why or _is_confidential(r):
        return ""
    return f" Reason: {why[:140]}{'...' if len(why) > 140 else ''}"


def _protected_bell(r) -> str:
    """The approver's line for California protected leave (bereavement.py)."""
    import bereavement
    return bereavement.bell_line(r)


def _bell_kind(r) -> str:
    """The request's type as a shared bell names it, e.g. "vacation". A
    confidential request still names its type (Neil, Sep 30: "It should say
    time off medical. It should not say time off medical cancer treatment") -
    only its note stays private, and bells never carry the note."""
    return r.type or "time off"


class TimeOffIn(BaseModel):
    type: str
    start_date: str
    end_date: str
    note: Optional[str] = ""
    start_time: Optional[str] = ""   # HH:MM - partial day; both empty = full day
    end_time: Optional[str] = ""
    confidential: Optional[bool] = False   # type + note shown only to the requester and approver
    # California protected leave (Neil, 12/03/2026, bereavement.py) - only
    # read for a Bereavement or Reproductive Loss request.
    relationship: Optional[str] = ""       # bereavement.RELATIONSHIPS key
    loss_date: Optional[str] = ""          # YYYY-MM-DD, the day of the loss
    pay_with: Optional[str] = ""           # '' (unpaid) | vacation | sick - the employee's choice
    # On personal / sick time pay_with is a leave_balances.pay_options key, ''
    # = what Nexus suggests (sick while there is some, else unpaid).
    family_medical: Optional[bool] = False   # the employee's own mark, never asked for (bereavement.FAMILY_MEDICAL)


def _protected_kind(db: Session, body, email: str, on_behalf: bool = False) -> str:
    """'bereavement' / 'reproductive_loss' when this request is California
    protected leave (bereavement.py: a California employee asking for one of
    the two), else ''. A manager's on-behalf form that sends no date of the
    loss files a plain reason as it always did."""
    import bereavement
    kind = bereavement.kind_of(body.type)
    if not kind or not bereavement.offered(db, email):
        return ""
    if on_behalf and not (getattr(body, "loss_date", "") or "").strip():
        return ""
    return kind


def _apply_protected(db: Session, row, body, kind: str, email: str) -> None:
    """Fill a new request's protected-leave fields and its verdict (filed
    whether or not the law protects it - bereavement.check says which)."""
    import bereavement
    rel = (body.relationship or "").strip() if kind == bereavement.BEREAVEMENT else ""
    loss = (body.loss_date or "").strip()[:10]
    pay = (body.pay_with or "").strip().lower()
    try:
        bereavement.validate(kind, rel, loss, pay, body.start_date, _employee_today(db, email))
    except ValueError as e:
        raise HTTPException(400, str(e))
    row.type = bereavement.TYPE_NAMES[kind]
    row.leave_kind, row.relationship, row.loss_date, row.pay_with = kind, rel, loss, pay
    row.confidential = 1        # the relative and the note are never the team's
    bereavement.stamp(row, bereavement.check(
        db, email=email, kind=kind, relationship=rel, loss_date=loss, start_date=row.start_date,
        end_date=row.end_date, start_time=row.start_time or "", end_time=row.end_time or "",
        exclude_id=row.id))


def _apply_pay(db: Session, row, body, email: str) -> None:
    """How an ordinary request is paid, and the employee's own mark that it is
    for a serious health condition (Neil, 12/29/2026)."""
    import bereavement
    import leave_balances
    try:
        leave_balances.set_pay(db, email, row, (body.pay_with or "").strip().lower())
    except ValueError as e:
        raise HTTPException(400, str(e))
    if body.family_medical and bereavement.offered(db, email):
        row.leave_kind = bereavement.FAMILY_MEDICAL
        row.confidential = 1


@router.get("/timeoff/pay-options")
def timeoff_pay_options(type: str, start: str, end: str, start_time: str = "", end_time: str = "",
                        user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What the request form offers under Pay With, for the caller only."""
    import leave_balances
    if _parse_day(end, "end date") < _parse_day(start, "start date"):
        raise HTTPException(400, "End date is before the start date")
    return leave_balances.pay_options(db, user["email"], SimpleNamespace(
        type=type, employee_email=user["email"], start_date=start, end_date=end,
        start_time=start_time, end_time=end_time)) or {"options": []}


@router.post("/timeoff")
def request_timeoff(body: TimeOffIn, user: dict = Depends(get_current_user),
                    db: Session = Depends(get_db)):
    protected = _protected_kind(db, body, user.get("email") or "")
    if not protected and not _timeoff_requests_on(db, user.get("email") or ""):
        # Admins can switch self-service requests off (Sep 29, Teams parity);
        # a manager can still file one on the person's behalf. Bereavement
        # and Reproductive Loss stay open (Neil, 12/03/2026): the law gives
        # the right, a settings switch cannot take it away.
        raise HTTPException(403, "Time-off requests are turned off. Ask your manager to add your time off.")
    if not protected:
        _check_timeoff_type(db, body.type, user.get("email") or "")
    try:
        s = datetime.strptime(body.start_date, "%Y-%m-%d")
        e = datetime.strptime(body.end_date, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "Dates must be YYYY-MM-DD")
    if e < s:
        raise HTTPException(400, "End date is before the start date")
    st, et = _timeoff_times(body)
    _lock_time_sheet(db, user["email"])   # a repeated send waits, then finds the first one
    _check_timeoff_overlap(db, user["email"], body.start_date, body.end_date, st, et)
    now = _now_iso()
    row = TimeOffRequest(id=str(uuid.uuid4()), employee_email=user["email"], type=body.type,
                         start_date=body.start_date, end_date=body.end_date,
                         start_time=st, end_time=et,
                         note=(body.note or "").strip()[:400], created_at=now,
                         confidential=1 if body.confidential else 0)
    if protected:
        _apply_protected(db, row, body, protected, user["email"])
    else:
        _apply_pay(db, row, body, user["email"])
    _check_ca_vacation(db, row)
    db.add(row)
    workflows.emit(db, "time_off.requested", subject=row, actor=user["email"])
    who = _display_name(db, user["email"])
    # A bell's text reaches every recipient alike (manager, HR contact, Global
    # Admins), so a confidential request never names its type there.
    _notify_team_alert(db, employee_email=user["email"], actor_email=user["email"],
                       title="Time-Off Request",
                       body=f"{who} requested {_bell_kind(row)} "
                            f"{_us_span(body.start_date, body.end_date)}{_timeoff_window(st, et)}."
                            f"{_bell_reason(row)}{_leave_balance_note(db, user['email'], row)}{_protected_bell(row)}",
                       ref_id=row.id, action={"view": "hr", "sub": "hr-time"}, owners_as_fallback=True,
                       extra_recipients=[*_approver_stand_ins(db, user["email"], user["email"]),
                                         *_skip_level_manager(db, user["email"])])
    db.commit()
    return _ser_timeoff(row, priv=_TimeoffPrivacy(db, user["email"]))


def _check_ca_vacation(db: Session, row, filing: bool = True) -> None:
    """California 2027 policy: never past the vacation hours the person will
    have on those days (ca_vacation_flow.py). Nothing for anyone else."""
    import ca_vacation_flow
    ca_vacation_flow.check_request(db, row, filing=filing)


def _leave_balance_note(db: Session, email: str, row) -> str:
    """" Vacation balance: 32 h, 8 h after this." for the approver's bell
    (leave_balances.py) - only once balances are set up, never for a
    confidential request (its type is shared, its balance is not needed)."""
    try:
        import leave_balances
        import bereavement
        split = leave_balances.split_of(row)
        if split and not _is_confidential(row):
            return f" Paid with: {leave_balances.split_words(split)}."
        bucket = leave_balances.bucket_of(bereavement.draw_type(row))
        if not bucket or _is_confidential(row):
            return ""
        b = leave_balances.balances(db, email)
        if not b.get("live"):
            return ""
        have = float(b[bucket]["available"]) - float(b[bucket]["upcoming"])
        need = leave_balances.request_hours(row, float(b["policy"].get("hoursPerDay") or 8), db)
        left = have - need
        if bucket == "sick":
            have, left = leave_balances.sick_fit(db, b, row)
        tail = f"{left:g} h after this" if left >= 0 else f"{-left:g} h more than they have - the rest would be unpaid"
        return f" {bucket.title()} balance: {have:g} h, {tail}."
    except Exception:  # noqa: BLE001 - a balance problem never blocks a request
        return ""


def _skip_level_manager(db: Session, email: str) -> list[str]:
    """A time-off request goes to the manager AND the manager's manager (Neil,
    Oct 18 2026: "manager plus plus" - when a manager is off they are actually
    off, so the level above has to see it too). [] when there is no second level."""
    def mgr_of(e):
        row = (db.query(NexusEmployee.manager_email)
               .filter(func.lower(NexusEmployee.work_email) == (e or "").strip().lower()).first())
        return ((row[0] if row else "") or "").strip().lower()
    first = mgr_of(email)
    second = mgr_of(first) if first else ""
    return [second] if second and second not in (first, (email or "").strip().lower()) else []


class TimeOffOnBehalfIn(TimeOffIn):
    employee_email: str
    # Mark Out (Neil, 12/13/2026): a manager or HR marks someone sick or away
    # and it is FINAL - approved at once, never pending.
    mark_out: bool = False


@router.post("/timeoff/on-behalf")
def request_timeoff_on_behalf(body: TimeOffOnBehalfIn, user: dict = Depends(require_team_write),
                              db: Session = Depends(get_db)):
    """Manager+ files a time-off request FOR an employee (Neil, Aug 11) -
    deliberately NOT Act As, which stays Global Admin only. The request is a
    normal pending request in the employee's name; requested_by records who
    filed it, the employee is told, and the approval flow is unchanged (the
    filing manager can approve it themselves right after, on the record)."""
    protected = _protected_kind(db, body, body.employee_email, on_behalf=True)
    if protected and body.mark_out:
        raise HTTPException(400, "Bereavement and Reproductive Loss leave is filed through Time Off - "
                                 "it needs the relative and the date of the loss.")
    # Did Not Show is a Mark Out reason only (time_off_marks.py): never a request, never a day ahead.
    no_show = time_off_marks.is_no_show(body.type)
    if no_show and not body.mark_out:
        raise HTTPException(400, "Did Not Show is for Mark Out only.")
    if no_show:
        body.type = time_off_marks.DID_NOT_SHOW
    elif not protected:
        _check_timeoff_type(db, body.type, body.employee_email)
    try:
        s = datetime.strptime(body.start_date, "%Y-%m-%d")
        e = datetime.strptime(body.end_date, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "Dates must be YYYY-MM-DD")
    if e < s:
        raise HTTPException(400, "End date is before the start date")
    target = (body.employee_email or "").strip().lower()
    if not target:
        raise HTTPException(400, "Pick the employee first")
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == target).first()
    if not emp:
        raise HTTPException(404, "No employee with that email")
    scope = _visible_emails(db, user)
    if scope is not None and target not in scope:
        raise HTTPException(403, "You can only file requests for your own team.")
    if body.mark_out and _is_own(user, target):
        raise HTTPException(403, "You can't mark yourself out - your manager or HR does that.")
    if no_show and body.end_date > _employee_today(db, target):
        raise HTTPException(400, "Did Not Show is for a day that is here or has passed.")
    st, et = _timeoff_times(body)
    _lock_time_sheet(db, target)
    _check_timeoff_overlap(db, target, body.start_date, body.end_date, st, et)
    now = _now_iso()
    if body.mark_out:
        return _mark_out(db, user, body, emp, target, st, et, now)
    row = TimeOffRequest(id=str(uuid.uuid4()), employee_email=target, type=body.type,
                         start_date=body.start_date, end_date=body.end_date,
                         start_time=st, end_time=et,
                         note=(body.note or "").strip()[:400], created_at=now,
                         requested_by=user["email"], confidential=1 if body.confidential else 0)
    if protected:
        _apply_protected(db, row, body, protected, target)
    else:
        _apply_pay(db, row, body, target)
    _check_ca_vacation(db, row)
    db.add(row)
    workflows.emit(db, "time_off.requested", subject=row, actor=user["email"], extra={"onBehalf": True})
    filer = _display_name(db, user["email"])
    if target != user["email"]:
        # The employee's own copy may name the type - it is theirs.
        _hr_notify(db, target, "Time-Off Request Filed for You",
                   f"{filer} requested {row.type} time off {_us_span(body.start_date, body.end_date)}{_timeoff_window(st, et)} "
                   "on your behalf" + (" (confidential)" if row.confidential else "") + " - you'll hear once it's decided.",
                   ref_id=row.id, action={"view": "timeclock", "sub": ""})
    _notify_team_alert(db, employee_email=target, actor_email=user["email"],
                       title="Time-Off Request",
                       body=f"{filer} filed a {_bell_kind(row)} request for {emp.first_name} {emp.last_name}: "
                            f"{_us_span(body.start_date, body.end_date)}{_timeoff_window(st, et)}.{_bell_reason(row)}"
                            f"{_protected_bell(row)}",
                       ref_id=row.id, action={"view": "hr", "sub": "hr-time"}, owners_as_fallback=True,
                       extra_recipients=_approver_stand_ins(db, target, user["email"]))
    db.commit()
    return _ser_timeoff(row, priv=_TimeoffPrivacy(db, user["email"]))


def _guard_leave_pay(db: Session, row, since: str, actor: str, employee_request: bool = False) -> None:
    """The review guard for leave that changes pay, called BEFORE the change.
    Only an India contractor's approved Vacation / Sick request is paid with no
    punch (india_contractor_pay.requested_leave), by the calendar month -
    anyone else's leave moves no figure, so their review is left alone."""
    if india_contractor_pay.request_class(row.type) not in india_contractor_pay.PAID_LEAVE:
        return
    em, end = (row.employee_email or "").strip().lower(), (row.end_date or row.start_date)
    rate = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
    day = since
    while day <= end:
        first, last = _month_bounds(day)
        if india_contractor_pay.scope(db, em, rate, first):
            _guard_review(db, em, day, actor, employee_request=employee_request)
        day = (date.fromisoformat(last) + timedelta(days=1)).isoformat()


def _mark_out(db: Session, user: dict, body, emp, target: str, st: str, et: str, now: str) -> dict:
    """Mark Out (Neil, 12/13/2026): a manager or HR marks someone sick or
    away for a day, some days or a few hours, and it is final - one approved
    request, so Late, the no-show scan and My Team stop counting the person
    at once. The caller is already checked: Manager and up or an HR Editor
    (require_team_write), the person inside their reach, never themselves.
    A company with Second Approval By HR does NOT send it on to HR - HR gets
    a copy (Neil: "Yes"). It never pays: no leave punch is written, the hours
    are paid only when someone puts them on the Time Sheet (Neil: "Time off
    should never pay itself out without manually putting it in")."""
    me = (user.get("email") or "").strip().lower()
    row = TimeOffRequest(id=str(uuid.uuid4()), employee_email=target, type=body.type,
                         start_date=body.start_date, end_date=body.end_date,
                         start_time=st, end_time=et,
                         note=(body.note or "").strip()[:400], created_at=now,
                         requested_by=me, confidential=1 if body.confidential else 0,
                         status="approved", approver=me, decided_at=now, decide_note="")
    _check_ca_vacation(db, row)
    _guard_leave_pay(db, row, row.start_date, me)
    db.add(row)
    workflows.emit(db, "time_off.requested", subject=row, actor=me, extra={"onBehalf": True, "markOut": True})
    workflows.emit(db, "time_off.decided", subject=row, actor=me, changes={"status": ("pending", "approved")},
                   extra={"decision": "approved", "note": "", "level": "manager", "markOut": True})
    by, who = _display_name(db, me), f"{emp.first_name or ''} {emp.last_name or ''}".strip() or _display_name(db, target)
    # The person's own copy may name the type - it is theirs.
    _hr_notify(db, target, "You Were Marked Out",
               f"{by} marked you out ({row.type}) {_when_of(row)}"
               + (" - kept confidential" if row.confidential else "") + ".",
               ref_id=row.id, requested_by=me, action={"view": "timeclock", "sub": ""})
    told = set(_team_alert_recipients(db, target, me, owners_as_fallback=True))
    _notify_team_alert(db, employee_email=target, actor_email=me, title="Marked Out",
                       body=f"{by} marked {who} out ({_bell_kind(row)}) {_when_of(row)}.{_bell_reason(row)}",
                       ref_id=row.id, action={"view": "hr", "sub": "hr-time-off"}, owners_as_fallback=True)
    import hr_access
    if _second_hr_on(db, target) and not hr_access.is_hr_for(db, me, target):
        for rcp in _hr_level_recipients(db, target, me):
            if rcp in told:
                continue
            _hr_notify(db, rcp, "Marked Out - Copy for HR",
                       f"{by} marked {who} out ({_bell_kind(row)}) {_when_of(row)}. "
                       f"No HR approval is needed - this is your copy.{_bell_reason(row)}",
                       ref_id=row.id, requested_by=me, action={"view": "hr", "sub": "hr-time-off"})
    _tell_reports_manager_off(db, row, "Your Manager Is Off", "is off")
    db.commit()
    return _ser_timeoff(row, priv=_TimeoffPrivacy(db, me))


@router.get("/timeoff/mine")
def my_timeoff(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (db.query(TimeOffRequest).filter(TimeOffRequest.employee_email == user["email"])
            .order_by(TimeOffRequest.created_at.desc()).limit(50).all())
    priv = _TimeoffPrivacy(db, user["email"])
    return _with_holidays(db, rows, [_ser_timeoff(r, priv=priv) for r in rows])


_TIMEOFF_LIST_LIMIT = 2000


@router.get("/timeoff")
def list_timeoff(status: str = "", from_: str = Query("", alias="from"), to: str = "",
                 limit: int = _TIMEOFF_LIST_LIMIT, user: dict = Depends(require_approval_read),
                 db: Session = Depends(get_db)):
    """Time off the caller may see, newest first. Paged by DATE (Oct 2,
    B2-12: a flat 300-row cap hid everything before 07/2025 on PROD):
    requests touching [from, to], `from` defaulting to 18 months ago.

    A stand-in (approver delegation) sees the delegator's people's PENDING
    requests and the ones they decided themselves - what approving needs,
    not the people's whole leave history."""
    q = db.query(TimeOffRequest)
    scope = _visible_emails(db, user)
    if scope is not None:
        q = q.filter(TimeOffRequest.employee_email.in_(scope))
    only_deleg = set(user.get("_deleg") or {})
    if only_deleg and scope is not None:
        own = _visible_emails(db, {k: v for k, v in user.items() if k != "_deleg"}) or set()
        only_deleg -= set(own)
        if only_deleg:
            from sqlalchemy import or_
            q = q.filter(or_(~TimeOffRequest.employee_email.in_(sorted(only_deleg)),
                             TimeOffRequest.status == "pending",
                             func.lower(TimeOffRequest.approver) == (user.get("email") or "").lower()))
    if status:
        q = q.filter(TimeOffRequest.status == status)
    lo = _parse_day(from_, "from date").isoformat() if from_ else (date.today() - timedelta(days=548)).isoformat()
    q = q.filter(TimeOffRequest.end_date >= lo)
    if to:
        q = q.filter(TimeOffRequest.start_date <= _parse_day(to, "to date").isoformat())
    try:
        cap = max(1, min(int(limit or _TIMEOFF_LIST_LIMIT), 10000))
    except (TypeError, ValueError):
        cap = _TIMEOFF_LIST_LIMIT
    rows = q.order_by(TimeOffRequest.start_date.desc(), TimeOffRequest.created_at.desc()).limit(cap).all()
    names = {e.work_email: f"{e.first_name} {e.last_name}".strip()
             for e in db.query(NexusEmployee).all() if e.work_email}
    priv = _TimeoffPrivacy(db, user["email"], user=user)
    # The nav badge counts these rows and throws them away: no recommendation
    # for it (leave balances, notice, coverage - some 20 statements a request).
    priv.hints = not user.get("_counts_only")
    return _mark_for(db, user, _with_holidays(db, rows, [_ser_timeoff(r, names, priv) for r in rows]), "email")


class TimeOffDecision(BaseModel):
    status: str                      # approved | rejected
    note: Optional[str] = ""
    remove_shifts: bool = False      # approving: mark the published shifts inside the leave for removal
    work_needs: Optional[bool] = None   # declining California vacation: was it for work needs? (ca_vacation_flow.py)


def _with_holidays(db: Session, rows: list, out: list) -> list:
    """Each full-day request carries `holidays`: the person's own company
    holidays inside it (ISO dates), so the screen's Days count skips them
    like the balance does (Neil, 11/07/2026). One holiday read per list."""
    full = [(r, o) for r, o in zip(rows, out) if r.start_date and not (r.start_time and r.end_time)]
    if not full:
        return out
    lo = min(r.start_date[:10] for r, _o in full)
    hi = max((r.end_date or r.start_date)[:10] for r, _o in full)
    per = {}
    for e, d in _holiday_days(db, {r.employee_email for r, _o in full}, lo, hi):
        per.setdefault(e, []).append(d)
    for r, o in full:
        a, b = r.start_date[:10], (r.end_date or r.start_date)[:10]
        o["holidays"] = sorted(d for d in per.get((r.employee_email or "").lower(), []) if a <= d <= b)
    return out


def _timeoff_shift_conflicts(db: Session, row: TimeOffRequest) -> list:
    """The person's PUBLISHED shifts inside the leave - the whole days, or,
    for part of a day, only the shifts those hours overlap (Oct 2, B2-8).
    Rows already on their way out are left alone."""
    em = (row.employee_email or "").lower()
    rows = [r for r in (db.query(ScheduledShift)
                        .filter(func.lower(ScheduledShift.employee_email) == em, ScheduledShift.published == 1,
                                ScheduledShift.pending_delete == 0,
                                ScheduledShift.work_date >= row.start_date, ScheduledShift.work_date <= row.end_date)
                        .order_by(ScheduledShift.work_date, ScheduledShift.start_hhmm).all())]
    st, et = getattr(row, "start_time", "") or "", getattr(row, "end_time", "") or ""
    if st and et:
        off = _interval(row.start_date, st, et)
        if not off:
            return []
        kept = []
        for r in rows:
            iv = _interval(r.work_date, r.start_hhmm, r.end_hhmm)
            if iv and iv[0] < off[1] and off[0] < iv[1]:
                kept.append(r)
        rows = kept
    return rows


def _tell_reports_manager_off(db: Session, row, title: str, verb: str) -> None:
    """A manager's time off reaches the people who report to them (Neil, call
    of 10/01: "If a manager is off, then the direct reports under them should
    also get an update ... give those notifications early so that people are
    not guessing"). Dates only - the kind of leave stays between the manager
    and whoever approved it. One bell per report; the Daily Briefing and
    Weekly Digest repeat it as the day comes closer."""
    mgr = (row.employee_email or "").strip().lower()
    if not mgr:
        return
    reports = [(e.work_email or "").strip().lower() for e in db.query(NexusEmployee)
               .filter(func.lower(NexusEmployee.manager_email) == mgr).all()]
    name = _display_name(db, mgr)
    when = (f"{_us_span(row.start_date, row.end_date)}"
            f"{_timeoff_window(getattr(row, 'start_time', '') or '', getattr(row, 'end_time', '') or '')}")
    for rep in sorted({r for r in reports if r and r != mgr}):
        _hr_notify(db, rep, title, f"Your manager {name} {verb} {when}.", ref_id=row.id,
                   requested_by=mgr, action={"view": "timeclock", "sub": ""})


def _guard_protected_refusal(db: Session, row, body, me: str) -> None:
    """Bereavement / Reproductive Loss (bereavement.py): only HR for the
    person may decline one, always with a note; a protected one is otherwise
    acknowledged, never refused."""
    import bereavement
    if body.status != "rejected" or not (getattr(row, "leave_kind", "") or ""):
        return
    if not bereavement.may_refuse(db, row, me):
        raise HTTPException(403, bereavement.refuse_message(row))
    if not (body.note or "").strip():
        raise HTTPException(400, "Say why - the employee reads it.")


def _tell_hr_medical(db: Session, row, actor: str, did: str, why: str) -> None:
    """Neil, 12/29/2026: a manager may decline time marked as a serious health
    condition, and HR must see that plainly - it stays across the top of HR's
    screen until they open it. Nothing when HR did it themselves."""
    import bereavement
    import hr_access
    if (row.leave_kind or "") != bereavement.FAMILY_MEDICAL or hr_access.is_hr_for(db, actor, row.employee_email):
        return
    who = _display_name(db, row.employee_email)
    for rcp in _hr_level_recipients(db, row.employee_email, actor):
        _hr_notify(db, rcp, f"HR Review Needed: Manager {did.title()} Medical Leave",
                   f"{_display_name(db, actor)} {did} {who}'s time off {_when_of(row)}. {who} marked it as being "
                   "for a serious health condition, theirs or a family member's, so the law may protect it. "
                   f"Reason given: {why}. If the time should be allowed, use Mark Out to record it.",
                   ref_id=row.id, requested_by=actor, action={"view": "hr", "sub": "hr-time-off"}, priority=1)


@router.patch("/timeoff/{req_id}")
def decide_timeoff(req_id: str, body: TimeOffDecision,
                   user: dict = Depends(require_approval_write), db: Session = Depends(get_db)):
    if body.status not in ("approved", "rejected"):
        raise HTTPException(400, "status must be approved or rejected")
    row = db.query(TimeOffRequest).filter(TimeOffRequest.id == req_id).with_for_update().first()
    if not row:
        raise HTTPException(404, "Request not found")
    _refuse_own_leave(user, row.employee_email)
    if _awaiting_hr(row):
        # The manager approved; HR decides now - whatever the caller's team.
        return _decide_hr_level(db, user, row, body)
    scope = _visible_emails(db, user)
    if scope is not None and row.employee_email not in scope:
        raise HTTPException(403, "You can only decide your own team's requests.")
    # Nobody decides their own time off (a manager's scope includes themself),
    # and a confidential request is decided only by its approvers.
    priv = _TimeoffPrivacy(db, user["email"])
    own = (row.employee_email or "").strip().lower() == (user.get("email") or "").strip().lower()
    if own and not priv.can_decide(row):
        raise HTTPException(403, "You can't approve or reject your own time off - your manager or HR decides it.")
    if not priv.can_decide(row):
        raise HTTPException(403, f"This request is confidential - only {priv.reviewer_names(row) or 'the approver'} can decide it.")
    if row.status != "pending":
        # A follow-up on an APPROVED request: the approver saw the conflicts
        # the approval returned and now asks to remove the shifts inside it.
        # Marks them only - the decision, approver and the person's bell stay.
        if row.status == "approved" and body.status == "approved" and body.remove_shifts:
            # A stand-in follows up only on the approvals they made themselves.
            if (_delegated_for(user, row.employee_email)
                    and (row.approver or "").strip().lower() != (user.get("email") or "").lower()):
                raise HTTPException(403, "Only whoever approved this time off can remove the shifts inside it.")
            conflicts = _timeoff_shift_conflicts(db, row)
            for r in conflicts:
                r.pending_delete = 1
            db.commit()
            presets = {s.id: s for s in db.query(Shift).all()} if conflicts else {}
            team_tz = _shift_zones(db, [(row.employee_email, "")])(row.employee_email) if conflicts else ""
            out = _ser_timeoff(row, priv=priv)
            out["conflicts"] = [_sched_dict(r, presets, effective=True, team_tz=team_tz) for r in conflicts]
            out["shiftsRemoved"] = len(conflicts)
            return out
        raise HTTPException(409, f"Already {row.status}")
    _guard_protected_refusal(db, row, body, user["email"])
    _ca_vacation_decision(db, row, body, user["email"])
    # Second Approval By HR (Oct 27 2026): the company wants HR to approve
    # too - the manager's approval moves it to HR, unless the manager IS HR
    # for this person (their one approval is HR's). Protected Bereavement /
    # Reproductive Loss leave is acknowledged once, never sent on to HR
    # (Neil, 12/03/2026).
    import hr_access
    import bereavement
    if (body.status == "approved" and _second_hr_on(db, row.employee_email)
            and not bereavement.is_protected(row)
            and not hr_access.is_hr_for(db, user["email"], row.employee_email)):
        return _approve_first_level(db, user, row, body, priv)
    if body.status == "approved":
        _guard_leave_pay(db, row, row.start_date, user["email"], employee_request=True)
    row.status = body.status
    row.approver = user["email"]
    row.decided_at = _now_iso()
    _close_approver_notices(db, [row.id], row.employee_email)
    # A stand-in's decision says who it was decided for (approver delegation).
    row.decide_note = _decided_note(db, user, row.employee_email, (body.note or "").strip()[:400])
    workflows.emit(db, "time_off.decided", subject=row, actor=user["email"],
                   changes={"status": ("pending", body.status)},
                   extra={"decision": body.status, "note": row.decide_note, "level": "manager"})
    _audit_delegated(db, user, row.employee_email, f"{body.status.title()} time off request", "time_off_requests", row.id)
    # The shifts this leave lands on, so the approver sees them - and, when
    # asked, marks them for removal in the same transaction (published, so
    # staff keep them until the next publish, like any removal).
    conflicts = _timeoff_shift_conflicts(db, row)
    if body.status == "approved" and body.remove_shifts:
        for r in conflicts:
            r.pending_delete = 1
    presets = {s.id: s for s in db.query(Shift).all()} if conflicts else {}
    team_tz = _shift_zones(db, [(row.employee_email, "")])(row.employee_email) if conflicts else ""
    _hr_notify(db, row.employee_email, f"Time Off {body.status.title()}",
               f"Your {row.type} request {_us_span(row.start_date, row.end_date)}"
               f"{_timeoff_window(getattr(row, 'start_time', '') or '', getattr(row, 'end_time', '') or '')} was {body.status}."
               + (f" Note: {row.decide_note}" if row.decide_note else ""),
               ref_id=row.id, action={"view": "timeclock", "sub": ""})
    if body.status == "approved":
        _tell_reports_manager_off(db, row, "Your Manager Is Off", "is off")
    else:
        _tell_hr_medical(db, row, user["email"], "declined", row.decide_note)
    db.commit()
    out = _ser_timeoff(row, priv=priv)
    out["conflicts"] = [_sched_dict(r, presets, effective=True, team_tz=team_tz) for r in conflicts]
    out["shiftsRemoved"] = len(conflicts) if body.status == "approved" and body.remove_shifts else 0
    return out


def _take_back_leave(db: Session, row, actor: str, whole: bool = False) -> SimpleNamespace:
    """Cancel approved leave, whoever asks: nothing of a leave that is over;
    one already started keeps the days taken and ends yesterday; else whole.
    `whole`: a Mark Out that was a mistake comes off all its days, one that has
    passed included (Neil, 12/31/2026). Answers what was canceled, shaped like
    the request."""
    em = (row.employee_email or "").strip().lower()
    today = _employee_today(db, em)
    old_end = row.end_date or row.start_date
    whole = whole and time_off_marks.is_mark_out(row)
    if old_end < today and not whole:
        raise HTTPException(409, "This time off is already over." + (
            " Ask your manager or HR if the days are wrong." if em == actor else ""))
    started = bool(row.start_date) and row.start_date < today and not whole
    cut_from = today if started else row.start_date
    _guard_leave_pay(db, row, cut_from, actor)
    # A Mark Out cut short is still one, so the days left can be taken back too
    # (01/01/2027): is_mark_out reads that it was filed and decided in one stroke.
    if not (started and time_off_marks.is_mark_out(row)):
        row.decided_at = _now_iso()
    if started:
        row.end_date = (date.fromisoformat(today) - timedelta(days=1)).isoformat()
    else:
        row.status = "cancelled"
    return SimpleNamespace(id=row.id, employee_email=em, type=row.type, leave_kind=row.leave_kind, started=started,
                           start_date=cut_from, end_date=old_end,
                           start_time="" if started else row.start_time or "", end_time="" if started else row.end_time or "")


@router.post("/timeoff/{req_id}/cancel")
def cancel_timeoff(req_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The requester withdraws their own request (Pranshu, Sep 16) - there was
    no way to take one back once filed. Self-service only: the requester, not
    a manager (that's still the approve/reject decision above). Pending or
    already-approved can both be cancelled; rejected/cancelled cannot. Approved
    days already taken stay (_take_back_leave)."""
    row = db.query(TimeOffRequest).filter(TimeOffRequest.id == req_id).with_for_update().first()
    if not row:
        raise HTTPException(404, "Request not found")
    if row.employee_email != user["email"]:
        raise HTTPException(403, "You can only cancel your own requests.")
    if row.status not in ("pending", "approved"):
        raise HTTPException(409, f"Already {row.status}")
    if time_off_marks.is_no_show(row.type):
        raise HTTPException(403, "Did Not Show was marked by your manager or HR. If it is wrong, ask them to take it back.")
    was_approved = row.status == "approved"
    gone = row
    if was_approved:
        gone = _take_back_leave(db, row, user["email"])
    else:
        row.status = "cancelled"
        row.decided_at = _now_iso()
    workflows.emit(db, "time_off.cancelled", subject=row, actor=user["email"],
                   changes={"end_date": (gone.end_date, row.end_date)} if was_approved and gone.started
                   else {"status": ("approved" if was_approved else "pending", "cancelled")},
                   extra={"wasApproved": was_approved, **({"canceledFrom": gone.start_date} if was_approved else {})})
    if not was_approved:
        _close_approver_notices(db, [row.id], row.employee_email)   # nothing left to decide
        # Their own "Awaiting HR Approval" notice has nothing left to wait for.
        for n in (db.query(NexusNotification)
                  .filter(NexusNotification.recipient == (row.employee_email or "").strip().lower(),
                          NexusNotification.ref_id == row.id, NexusNotification.title == _HR_WAIT_TITLE).all()):
            n.actioned = True
    if was_approved:
        _notify_team_alert(db, employee_email=user["email"], actor_email=user["email"],
                           title="Time Off Canceled",
                           body=f"{_display_name(db, user['email'])} canceled their {_bell_kind(row)} request "
                                f"{_when_of(gone)}.",
                           ref_id=row.id, action={"view": "hr", "sub": "hr-time"})
        _tell_reports_manager_off(db, gone, "Your Manager's Time Off Is Canceled", "is no longer off")
    db.commit()
    return _ser_timeoff(row, priv=_TimeoffPrivacy(db, user["email"]))


# ── A manager cancels approved time off (Pranshu, 11/11/2026) ────────────────
# From the Shift Planner's leave bar: plans changed and the approved leave has
# to go. Whoever could decide the request may cancel it (the same team, privacy
# and delegation rules as decide_timeoff), never their own. A leave that has
# already started keeps the days before the employee's today (they were taken)
# and loses the rest; one that has not started is canceled whole. The employee
# gets a priority notice and an email with a Teams button to talk to the
# manager. The response names the person's usual shift and the days it could
# go back on, so the planner can offer to add them (as drafts - they reach the
# employee when the manager Shares the week).
class ManagerCancelIn(BaseModel):
    reason: Optional[str] = ""
    whole: bool = False                # a Mark Out made by mistake: all of its days come off


def _usual_shift_days(db: Session, email: str, lo: str, hi: str) -> Optional[dict]:
    """The person's usual preset and the days in [lo, hi] it could fill: its
    working days, not a company holiday, no shift already there, no other
    live time off."""
    a = db.query(ShiftAssignment).filter(ShiftAssignment.employee_email == email).first()
    s = db.query(Shift).filter(Shift.id == a.shift_id).first() if a and a.shift_id else None
    if not s or not lo or lo > hi:
        return None
    works = {int(x) for x in str(s.days or "").split(",") if x.strip().isdigit()}   # ISO, Mon=1
    taken = {r.work_date for r in db.query(ScheduledShift.work_date)
             .filter(ScheduledShift.employee_email == email, ScheduledShift.work_date >= lo,
                     ScheduledShift.work_date <= hi, ScheduledShift.pending_delete == 0).all()}
    off = [(r.start_date, r.end_date) for r in db.query(TimeOffRequest)
           .filter(TimeOffRequest.employee_email == email, TimeOffRequest.status.in_(["approved", "pending"]),
                   TimeOffRequest.start_date <= hi, TimeOffRequest.end_date >= lo).all()]
    holidays = {d for _e, d in _holiday_days(db, [email], lo, hi)}
    days, d = [], date.fromisoformat(lo)
    while d.isoformat() <= hi:
        ds = d.isoformat()
        if (d.isoweekday() in works and ds not in taken and ds not in holidays
                and not any(a0 <= ds <= b0 for a0, b0 in off)):
            days.append(ds)
        d += timedelta(days=1)
    return {"shiftId": s.id, "name": s.name or "", "start": s.start_hhmm or "", "end": s.end_hhmm or "",
            "dates": days} if days else None


@router.post("/timeoff/{req_id}/manager-cancel")
def manager_cancel_timeoff(req_id: str, body: ManagerCancelIn, bt: BackgroundTasks,
                           user: dict = Depends(require_approval_write), db: Session = Depends(get_db)):
    row = db.query(TimeOffRequest).filter(TimeOffRequest.id == req_id).with_for_update().first()
    if not row:
        raise HTTPException(404, "Request not found")
    em = (row.employee_email or "").strip().lower()
    me = (user.get("email") or "").strip().lower()
    if _is_own(user, em):
        raise HTTPException(403, "This is your own time off - cancel it from My Time Off.")
    scope = _visible_emails(db, user)
    if scope is not None and em not in scope:
        raise HTTPException(403, "You can only cancel your own team's time off.")
    priv = _TimeoffPrivacy(db, me)
    if not priv.can_decide(row):
        raise HTTPException(403, f"Only {priv.reviewer_names(row) or 'the approver'} can cancel this time off.")
    if row.status != "approved":
        raise HTTPException(409, f"Only approved time off can be canceled here - this one is {row.status}.")
    import bereavement
    if (getattr(row, "leave_kind", "") or "") and not bereavement.may_refuse(db, row, me):
        # Taking acknowledged Bereavement / Reproductive Loss leave away is
        # refusing it (bereavement.py): HR's, or the employee's own Cancel.
        raise HTTPException(403, "Only HR or the employee can cancel Bereavement or Reproductive Loss leave.")
    if row.leave_kind == bereavement.FAMILY_MEDICAL and not (body.reason or "").strip():
        raise HTTPException(400, "Say why - the employee and HR read it.")
    gone = _take_back_leave(db, row, me, whole=body.whole)
    started, cut_from, old_end = gone.started, gone.start_date, gone.end_date
    reason = (body.reason or "").strip()[:400]
    manager = _display_name(db, me)
    kind = _bell_kind(row)
    canceled_span, when = _us_span(cut_from, old_end), _when_of(gone)
    kept = f"The days already taken ({_us_span(row.start_date, row.end_date)}) stay as time off." if started else ""
    _tell_hr_medical(db, SimpleNamespace(id=row.id, employee_email=em, leave_kind=row.leave_kind, start_date=cut_from,
                                         end_date=old_end, start_time=row.start_time, end_time=row.end_time), me, "canceled", reason)
    row.decide_note = (f"Canceled by {manager}" + (f" ({canceled_span})" if started else "")
                       + (f": {reason}" if reason else ""))[:500]
    workflows.emit(db, "time_off.cancelled", subject=row, actor=me,
                   changes={"end_date": (old_end, row.end_date)} if started else {"status": ("approved", "cancelled")},
                   extra={"wasApproved": True, "by": "manager", "reason": reason, "canceledFrom": cut_from})
    _audit_delegated(db, user, em, "Canceled approved time off", "time_off_requests", row.id)
    _hr_notify(db, em, "Your Manager Canceled Your Time Off",
               f"{manager} canceled your approved {kind} time off {when}."
               + (f"\n{kept}" if kept else "") + (f"\nReason: {reason}" if reason else ""),
               ref_id=row.id, requested_by=me, action={"view": "timeclock", "sub": ""}, priority=1)
    _notify_team_alert(db, employee_email=em, actor_email=me, title="Time Off Canceled",
                       body=f"{manager} canceled {_display_name(db, em)}'s {kind} time off {when}.",
                       ref_id=row.id, action={"view": "hr", "sub": "hr-time"})
    # Their own reports hear about the canceled days only (a started leave's
    # row now ends yesterday).
    _tell_reports_manager_off(db, gone, "Your Manager's Time Off Is Canceled", "is no longer off")
    emp = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em).first()
    import timeoff_cancel_mail
    mail = timeoff_cancel_mail.build(db, employee_email=em, employee_first=(emp.first_name if emp else "") or "",
                                     manager_email=me, manager_name=manager, kind=kind, when=when,
                                     reason=reason, kept_note=kept)
    db.flush()
    usual = _usual_shift_days(db, em, cut_from, old_end)
    db.commit()
    bt.add_task(timeoff_cancel_mail.send, [mail])
    out = _ser_timeoff(row, priv=priv)
    out["usual"] = usual
    out["employeeName"] = _display_name(db, em)
    return out


# ── Second Approval By HR (Neil, Oct 27 2026) ───────────────────────────────
# A per-company switch (Settings > Time Off & Leave > Time Off Approval, layered
# through scoped_settings, off by default). When it is on, a manager's
# approval is the first level: the request stays 'pending' with
# approval_stage 'hr' - so balances, the schedule, payroll and every other
# reader still treat it as not approved - until HR (timesheet_review.is_hr:
# the company's HR contact, an administrator or a Full HR grant) approves or
# rejects it. Nobody decides their own request, and the manager who approved
# the first level does not approve the second. A manager who is HR for the
# person approves both levels at once. The employee's bell is ONE notice for
# the workflow, updated in place ("Awaiting HR Approval" -> "Approved" /
# "Rejected"). A request already waiting for HR keeps waiting if the switch
# is turned off.
_TIMEOFF_APPROVAL_KEY = "timeoff.approval"
_TIMEOFF_APPROVAL_DEFAULT = {"secondHr": False}
_HR_WAIT_TITLE = "Time Off Awaiting HR Approval"


def _timeoff_approval_cfg(db: Session, company_id: str = "") -> dict:
    cfg = scoped_settings.get(db, _TIMEOFF_APPROVAL_KEY, _TIMEOFF_APPROVAL_DEFAULT, company_id)
    cfg["secondHr"] = bool(cfg.get("secondHr"))
    return cfg


def _second_hr_on(db: Session, email: str) -> bool:
    """The employee's company's switch (their company's override, else the
    default for every company)."""
    return _timeoff_approval_cfg(db, _company_of(db, (email or "").strip().lower()))["secondHr"]


@router.get("/timeoff/approval-settings")
def get_timeoff_approval(company: str = "", user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    cid = _pay_company(db, company, user)
    return _pay_rule_payload(db, _TIMEOFF_APPROVAL_KEY, _timeoff_approval_cfg(db, cid), cid, user)


class TimeOffApprovalIn(BaseModel):
    secondHr: bool = False
    reset: bool = False


@router.put("/timeoff/approval-settings")
def set_timeoff_approval(body: TimeOffApprovalIn, company: str = "", user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    """Administrators and Full HR - who approves leave is HR's policy."""
    from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, level_for
    me = (user.get("email") or "").strip().lower()
    if not (level_for(me, db) >= _LEVELS["administrator"] or _module_level(me, "hr", db) >= _MODULE_LEVEL_RANK["full"]):
        raise HTTPException(403, "Only an administrator or HR with Full access can change this.")
    cid = _pay_company(db, company, user)
    _save_pay_rule(db, _TIMEOFF_APPROVAL_KEY, {"secondHr": bool(body.secondHr)}, cid, body.reset, user)
    return _pay_rule_payload(db, _TIMEOFF_APPROVAL_KEY, _timeoff_approval_cfg(db, cid), cid, user)


# ── Time off in Outlook (Neil, 12/05/2026, timeoff_calendar.py) ───────────
# One switch, OFF until a company turns it on: approved time off shows on the
# person's Outlook calendar as an all-day Out of Office event. Layered like
# the approval rule above; the same people change it.

@router.get("/timeoff/outlook-settings")
def get_timeoff_outlook(company: str = "", user: dict = Depends(require_team_read), db: Session = Depends(get_db)):
    import timeoff_calendar
    cid = _pay_company(db, company, user)
    return {**_pay_rule_payload(db, timeoff_calendar.SETTING_KEY, timeoff_calendar.setting(db, cid), cid, user),
            "outlook": timeoff_calendar.status(db)}


class TimeOffOutlookIn(BaseModel):
    on: bool = False
    reset: bool = False


@router.put("/timeoff/outlook-settings")
def set_timeoff_outlook(body: TimeOffOutlookIn, company: str = "", user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """Administrators and Full HR - the same people who set how leave is approved."""
    import timeoff_calendar
    from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, level_for
    me = (user.get("email") or "").strip().lower()
    if not (level_for(me, db) >= _LEVELS["administrator"] or _module_level(me, "hr", db) >= _MODULE_LEVEL_RANK["full"]):
        raise HTTPException(403, "Only an administrator or HR with Full access can change this.")
    cid = _pay_company(db, company, user)
    _save_pay_rule(db, timeoff_calendar.SETTING_KEY, {"on": bool(body.on)}, cid, body.reset, user)
    return {**_pay_rule_payload(db, timeoff_calendar.SETTING_KEY, timeoff_calendar.setting(db, cid), cid, user),
            "outlook": timeoff_calendar.status(db)}


def _hr_level_recipients(db: Session, employee_email: str, actor: str) -> list:
    """Who hears that a request waits for HR: the company's HR contact; with
    none on file, the Global Admins. Never the employee or the actor."""
    import timesheet_review
    em, actor = (employee_email or "").strip().lower(), (actor or "").strip().lower()
    hr = timesheet_review.hr_of(db, em)
    out = [hr] if hr and hr not in (em, actor) else []
    if not out:
        out = sorted({(r.email or "").strip().lower() for r in db.query(NexusRole)
                      .filter(NexusRole.role == "owner").all()} - {"", em, actor})
    return out


def _ca_vacation_decision(db: Session, row, body, me: str) -> None:
    if body.status == "approved":
        _check_ca_vacation(db, row, filing=False)
    else:
        import ca_vacation_flow
        ca_vacation_flow.denied(db, row, body.work_needs, me)


def _notify_in_place(db: Session, recipient: str, ref_id: str, match_title: str, title: str, body: str,
                     action: Optional[dict] = None) -> None:
    """One bell per workflow: update the recipient's notice for this request
    (found by its title) in place and mark it unread, else write it."""
    em = (recipient or "").strip().lower()
    if not em:
        return
    n = (db.query(NexusNotification)
         .filter(NexusNotification.recipient == em, NexusNotification.ref_id == ref_id,
                 NexusNotification.type == "custom_alert", NexusNotification.title == match_title)
         .order_by(NexusNotification.created_at.desc()).first())
    if n is None:
        _hr_notify(db, em, title, body, ref_id=ref_id, action=action)
        return
    n.title, n.body, n.read_by, n.actioned = title, body, "", False
    n.created_at = datetime.now(timezone.utc).isoformat()
    if action:
        n.action = json.dumps(action)


def _when_of(row) -> str:
    return (f"{_us_span(row.start_date, row.end_date)}"
            f"{_timeoff_window(getattr(row, 'start_time', '') or '', getattr(row, 'end_time', '') or '')}")


def _approve_first_level(db: Session, user: dict, row, body, priv) -> dict:
    """The manager's approval when the company wants HR's too: the request
    moves to HR and stays pending."""
    me = (user.get("email") or "").strip().lower()
    row.approval_stage = "hr"
    row.first_approver = me
    row.first_decided_at = _now_iso()
    row.first_note = _decided_note(db, user, row.employee_email, (body.note or "").strip()[:400])
    _close_approver_notices(db, [row.id], row.employee_email)
    _audit_delegated(db, user, row.employee_email, "Approved time off request (first level)", "time_off_requests", row.id)
    who, by = _display_name(db, row.employee_email), _display_name(db, me)
    for rcp in _hr_level_recipients(db, row.employee_email, me):
        _hr_notify(db, rcp, "Time-Off Request Awaiting HR Approval",
                   f"{by} approved {who}'s {_bell_kind(row)} request {_when_of(row)}. It needs HR approval."
                   f"{_bell_reason(row)}",
                   ref_id=row.id, requested_by=me, action={"view": "hr", "sub": "hr-time-off"})
    _notify_in_place(db, row.employee_email, row.id, _HR_WAIT_TITLE, _HR_WAIT_TITLE,
                     f"Your manager approved your {row.type} request {_when_of(row)}. It now waits for HR "
                     "approval - you'll hear once HR decides.", action={"view": "timeclock", "sub": ""})
    conflicts = _timeoff_shift_conflicts(db, row)
    presets = {s.id: s for s in db.query(Shift).all()} if conflicts else {}
    team_tz = _shift_zones(db, [(row.employee_email, "")])(row.employee_email) if conflicts else ""
    db.commit()
    out = _ser_timeoff(row, priv=_TimeoffPrivacy(db, me))
    out["conflicts"] = [_sched_dict(r, presets, effective=True, team_tz=team_tz) for r in conflicts]
    out["shiftsRemoved"] = 0
    return out


def _decide_hr_level(db: Session, user: dict, row, body) -> dict:
    """HR's decision on a request the manager approved - the final word."""
    if body.status not in ("approved", "rejected"):
        raise HTTPException(400, "status must be approved or rejected")
    me = (user.get("email") or "").strip().lower()
    priv = _TimeoffPrivacy(db, me)
    _refuse_own_leave(user, row.employee_email)
    if (row.employee_email or "").strip().lower() == me:
        raise HTTPException(403, "You can't approve or reject your own time off - your manager or HR decides it.")
    if not priv.can_decide(row):
        if me == (row.first_approver or "").strip().lower():
            raise HTTPException(403, "You approved the first level - HR approves the second.")
        raise HTTPException(403, "This request waits for HR approval - HR decides it.")
    _guard_protected_refusal(db, row, body, me)
    _ca_vacation_decision(db, row, body, me)
    if body.status == "approved":
        _guard_leave_pay(db, row, row.start_date, me, employee_request=True)
    row.status = body.status
    row.approver = me
    row.decided_at = _now_iso()
    row.decide_note = (body.note or "").strip()[:400]
    workflows.emit(db, "time_off.decided", subject=row, actor=me, changes={"status": ("pending", body.status)},
                   extra={"decision": body.status, "note": row.decide_note, "level": "hr"})
    _close_approver_notices(db, [row.id], row.employee_email)
    conflicts = _timeoff_shift_conflicts(db, row)
    if body.status == "approved" and body.remove_shifts:
        for r in conflicts:
            r.pending_delete = 1
    presets = {s.id: s for s in db.query(Shift).all()} if conflicts else {}
    team_tz = _shift_zones(db, [(row.employee_email, "")])(row.employee_email) if conflicts else ""
    _notify_in_place(db, row.employee_email, row.id, _HR_WAIT_TITLE, f"Time Off {body.status.title()}",
                     f"Your {row.type} request {_when_of(row)} was {body.status} by HR."
                     + (f" Note: {row.decide_note}" if row.decide_note else ""),
                     action={"view": "timeclock", "sub": ""})
    first = (row.first_approver or "").strip().lower()
    if first and first != me:
        _hr_notify(db, first, f"Time Off {body.status.title()} by HR",
                   f"HR {body.status} {_display_name(db, row.employee_email)}'s {_bell_kind(row)} request "
                   f"{_when_of(row)} that you approved.",
                   ref_id=row.id, requested_by=me, action={"view": "hr", "sub": "hr-time-off"})
    if body.status == "approved":
        _tell_reports_manager_off(db, row, "Your Manager Is Off", "is off")
    db.commit()
    out = _ser_timeoff(row, priv=priv)
    out["conflicts"] = [_sched_dict(r, presets, effective=True, team_tz=team_tz) for r in conflicts]
    out["shiftsRemoved"] = len(conflicts) if body.status == "approved" and body.remove_shifts else 0
    return out


@router.post("/timeoff/{req_id}/hr-decision")
def hr_decide_timeoff(req_id: str, body: TimeOffDecision, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """HR's door to the second level - an HR contact need not hold the team
    approval rights the manager's PATCH asks for."""
    row = db.query(TimeOffRequest).filter(TimeOffRequest.id == req_id).with_for_update().first()
    if not row:
        raise HTTPException(404, "Request not found")
    # Bereavement / Reproductive Loss (bereavement.py): HR for the person
    # may decide it at any stage - the only one who may decline it.
    if not _awaiting_hr(row) and not (row.status == "pending" and (row.leave_kind or "")):
        raise HTTPException(409, "This request is not waiting for HR approval.")
    import bereavement
    import hr_access
    if (not _awaiting_hr(row) and row.leave_kind == bereavement.FAMILY_MEDICAL
            and not hr_access.is_hr_for(db, user["email"], row.employee_email)):
        # A manager's decision goes through their own route, which tells HR.
        raise HTTPException(403, "Only HR for this person decides here.")
    return _decide_hr_level(db, user, row, body)


class ProofSeenIn(BaseModel):
    kind: str = ""       # one of bereavement.PROOF_KINDS


def _proof_row(db: Session, req_id: str, me: str):
    """The Bereavement request HR is working on, refused for anyone else."""
    import bereavement
    import hr_access
    row = db.query(TimeOffRequest).filter(TimeOffRequest.id == req_id).with_for_update().first()
    if not row:
        raise HTTPException(404, "Request not found")
    em = (row.employee_email or "").strip().lower()
    if em == me or not hr_access.is_hr_for(db, me, em):
        raise HTTPException(403, "Only HR for this person can ask for proof.")
    if (row.leave_kind or "") != bereavement.BEREAVEMENT:
        # 12945.6 gives no right to ask for proof of a reproductive loss.
        raise HTTPException(400, "Proof can be asked for Bereavement leave only.")
    return row


@router.post("/timeoff/{req_id}/proof-request")
def ask_bereavement_proof(req_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """HR asks for proof of a death (Gov. Code 12945.7, Neil 12/03/2026:
    "HR may ask, never required"): within 30 days of the first day of leave,
    once. The leave itself never waits on it, and the document goes to HR,
    never into Nexus."""
    import bereavement
    import timesheet_review
    me = (user.get("email") or "").strip().lower()
    row = _proof_row(db, req_id, me)
    if row.status not in ("pending", "approved"):
        raise HTTPException(409, f"This request is {row.status}.")
    if row.proof_asked_at:
        raise HTTPException(409, "Proof was already asked for.")
    if not bereavement.proof_window_open(row, _employee_today(db, row.employee_email)):
        raise HTTPException(409, f"Proof can be asked for only within {bereavement.PROOF_DAYS} days of the first day off.")
    row.proof_asked_at, row.proof_asked_by = _now_iso(), me
    hr = timesheet_review.hr_of(db, row.employee_email) or me
    _hr_notify(db, row.employee_email, "Proof for Your Bereavement Leave",
               f"{_display_name(db, me)} asked for proof of the loss for your Bereavement leave "
               f"{_us_span(row.start_date, row.end_date)}. Any one of these works: a death certificate, a "
               "published obituary, or a written note from a funeral home, mortuary, burial society, "
               "crematorium, religious institution or government agency. Please give it to "
               f"{_display_name(db, hr)} directly - Nexus doesn't keep the document. Your leave stands "
               "while you get it, and it stays confidential.",
               ref_id=row.id, requested_by=me, action={"view": "timeclock", "sub": ""})
    db.commit()
    return _ser_timeoff(row, priv=_TimeoffPrivacy(db, me))


@router.post("/timeoff/{req_id}/proof-seen")
def bereavement_proof_seen(req_id: str, body: ProofSeenIn, user: dict = Depends(get_current_user),
                           db: Session = Depends(get_db)):
    """HR records that it saw the proof and what it was - never the file."""
    import bereavement
    me = (user.get("email") or "").strip().lower()
    row = _proof_row(db, req_id, me)
    kind = (body.kind or "").strip()
    if kind not in bereavement.PROOF_KINDS:
        raise HTTPException(400, f"Pick what you saw: {', '.join(bereavement.PROOF_KINDS)}.")
    if not row.proof_asked_at:
        raise HTTPException(409, "Ask for proof first.")
    if row.proof_received_at:
        raise HTTPException(409, "Proof is already recorded.")
    row.proof_received_at, row.proof_received_by, row.proof_kind = _now_iso(), me, kind
    db.commit()
    return _ser_timeoff(row, priv=_TimeoffPrivacy(db, me))


@router.get("/timeoff/awaiting-hr")
def timeoff_awaiting_hr(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The requests waiting for THIS caller as HR (second level)."""
    me = (user.get("email") or "").strip().lower()
    rows = (db.query(TimeOffRequest)
            .filter(TimeOffRequest.status == "pending", TimeOffRequest.approval_stage == "hr")
            .order_by(TimeOffRequest.start_date.asc()).limit(_TIMEOFF_LIST_LIMIT).all())
    priv = _TimeoffPrivacy(db, me)
    mine = [r for r in rows if priv.can_decide(r)]
    if not mine:
        return []
    names = {e.work_email: f"{e.first_name} {e.last_name}".strip()
             for e in db.query(NexusEmployee).all() if e.work_email}
    return [_ser_timeoff(r, names, priv) for r in mine]


# ── Team Leave Calendar (Neil, Oct 27 2026) ─────────────────────────────────
# One month of who is out, in the Time Off area (People > Time > Time Off and
# Workday > Time Off). Whose leave a viewer sees, and how much of it:
#   * in full (approved AND pending, with the kind of leave): the people the
#     viewer manages (_visible_emails - a manager's own team per the Oct 6
#     rule, the whole company for an administrator or an unrestricted People
#     grant, a scoped grant's companies), a company HR contact's whole
#     company, and their own;
#   * approved only, as "Out": the rest of the viewer's own team (their
#     manager, the people who share that manager, their direct reports) -
#     what the Contact Directory already shows anyone ("Off Today", never
#     the type).
# A confidential request reads "Out" to anyone who may not see its reason
# (_TimeoffPrivacy.can_see). Company holidays of the people shown are marked.

@router.get("/timeoff/calendar")
def timeoff_calendar(month: str = "", company: str = "", user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    from models import HrEntity
    me = (user.get("email") or "").strip().lower()
    try:
        y, m = (int(x) for x in (month or date.today().strftime("%Y-%m"))[:7].split("-"))
        first = date(y, m, 1)
    except (TypeError, ValueError):
        raise HTTPException(400, "month is YYYY-MM")
    last = (first.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
    lo, hi = first.isoformat(), last.isoformat()
    emps = {(e.work_email or "").strip().lower(): e for e in db.query(NexusEmployee)
            .filter(NexusEmployee.work_email != "", NexusEmployee.status.in_(["active", "onboarding"]),
                    payroll_staff.staff_clause()).all()}
    vis = _visible_emails(db, user)
    full = set(emps) if vis is None else {(e or "").lower() for e in vis}
    hr_cos = {e.id for e in db.query(HrEntity).filter(func.lower(HrEntity.hr_contact_email) == me).all()}
    if hr_cos:
        full |= {em for em, e in emps.items() if (e.company or "") in hr_cos}
    full.add(me)
    mine = emps.get(me)
    mgr = ((mine.manager_email if mine else "") or "").strip().lower()
    team = {me}
    if mgr:
        team.add(mgr)
        team |= {em for em, e in emps.items() if (e.manager_email or "").strip().lower() == mgr}
    team |= {em for em, e in emps.items() if (e.manager_email or "").strip().lower() == me}
    shown = {em for em in (full | team) if em in emps}
    cid = (company or "").strip()
    if cid:
        shown = {em for em in shown if (emps[em].company or "") == cid}
    names = {em: (f"{e.first_name or ''} {e.last_name or ''}".strip() or em) for em, e in emps.items()}
    rows = (db.query(TimeOffRequest)
            .filter(TimeOffRequest.status.in_(["approved", "pending"]),
                    TimeOffRequest.start_date <= hi, TimeOffRequest.end_date >= lo,
                    func.lower(TimeOffRequest.employee_email).in_(sorted(shown)))
            .order_by(TimeOffRequest.start_date.asc()).all()) if shown else []
    priv = _TimeoffPrivacy(db, me)
    entries = []
    for r in rows:
        em = (r.employee_email or "").strip().lower()
        detail = em in full
        if not detail and r.status != "approved":
            continue
        see = detail and priv.can_see(r)
        kind = (r.type or "time off").replace("_", " ").title()
        entries.append({"id": r.id, "email": em, "name": names.get(em, em),
                        "startDate": r.start_date, "endDate": r.end_date or r.start_date,
                        "startTime": getattr(r, "start_time", "") or "", "endTime": getattr(r, "end_time", "") or "",
                        "status": r.status if detail else "approved",
                        "awaitingHr": detail and _awaiting_hr(r),
                        "label": kind if see else "Out", "own": em == me})
    holidays = {}
    for em, days in _company_holidays_for_many(db, {em: emps[em] for em in shown}, lo, hi).items():
        for d, h in days.items():
            holidays.setdefault((d, h.get("name") or "Holiday"), h.get("type") or "mandatory")
    can_pick = vis is None or len(hr_cos) > 1
    companies = []
    if can_pick:
        allowed = None if vis is None else hr_cos
        companies = [{"id": e.id, "name": e.name or ""} for e in db.query(HrEntity).order_by(HrEntity.name).all()
                     if allowed is None or e.id in allowed]
    return {"month": first.strftime("%Y-%m"), "start": lo, "end": hi,
            "scope": "all" if vis is None else ("company" if hr_cos else ("team" if len(full) > 1 else "own")),
            "people": len(shown), "company": cid, "companies": companies,
            "entries": entries,
            "holidays": [{"date": d, "name": n, "type": t} for (d, n), t in sorted(holidays.items())]}


# ── Add Time (Neil, Oct 14 2026) ─────────────────────────────────────────────
# A manager adds a whole shift - or a run of them - for someone who did not
# clock in right ("Dean forgot all week"). One request, every day judged with
# the same three guards a single manager punch gets (finalized period, review
# lock, punch order), a day that cannot take time is SKIPPED with its reason
# rather than failing the batch, one notice pair instead of one per punch,
# and a batch id on every punch written together so the whole batch can be
# undone. The day picker in the modal reads /add-time/days first, so the
# manager sees what each day already holds before choosing it.

class AddTimeDay(BaseModel):
    date: str                      # the employee's local date, YYYY-MM-DD
    in_at: str = ""                # UTC ISO
    out_at: str = ""               # UTC ISO
    break_start_at: str = ""       # UTC ISO - an unpaid break inside the shift (optional)
    break_min: int = 0
    force: bool = False            # a second segment on a day that already has time
    tz_offset_min: Optional[int] = None   # this day's own offset (DST can differ across a batch)


class AddTimeIn(BaseModel):
    employee_email: str
    reason: str
    days: List[AddTimeDay] = []
    tz_offset_min: Optional[int] = 0   # the zone the times were typed in (JS getTimezoneOffset)
    category: Optional[str] = ""       # job / leave type on each in-punch ("Sick Day", "Vacation"...)
    dry_run: bool = False


_ADD_TIME_MAX_DAYS = 31


def _add_time_scope(db: Session, user: dict, email: str) -> str:
    em = (email or "").strip().lower()
    if not em:
        raise HTTPException(400, "employee_email is required")
    scope = _visible_emails(db, user)
    if scope is not None and em not in scope:
        raise HTTPException(403, "You can only add time for your own team.")
    return em


def _add_time_day_state(db: Session, email: str, d: str) -> dict:
    """What a day already holds, in the words the modal shows: `empty`,
    `needs_out` (an open shift), `needs_in` (a clock-out with no clock-in),
    `has_time` (closed pairs) or `live` (on the clock right now)."""
    # The day with its neighbours: an overnight shift's clock-out is dated
    # the NEXT local day, and _day_summaries pairs across the whole run, so
    # a normally punched night shift reads as closed time on the day it
    # started - not as a missing out plus a missing in (same reason
    # _period_exceptions reads one day past its range).
    d0 = date.fromisoformat(d)
    around = _live_punches(db, email, (d0 - timedelta(days=1)).isoformat(), (d0 + timedelta(days=1)).isoformat())
    summ = _day_summaries(around, _round_min(db, email), break_cfg=_break_cfg_for(db, email)).get(d, {})
    flags = set(summ.get("flags", []))
    own = [p for p in around if p.local_date == d]
    if _clocked_in_now(db, email) == d:
        state = "live"
    elif "missing_out" in flags:
        state = "needs_out"
    elif "out_without_in" in flags:
        state = "needs_in"
    elif summ.get("workedMin") or any(p.kind == "in" for p in own):
        state = "has_time"
    else:
        state = "empty"
    ins = [p for p in own if p.kind == "in"]
    outs = [p for p in own if p.kind == "out"]
    # The day's closed in/out pairs, so a forced second shift cannot be laid
    # over time that is already there.
    pairs, open_in = [], None
    for p in sorted(around, key=lambda x: x.at or ""):
        if p.kind == "in":
            open_in = p
        elif p.kind == "out" and open_in:
            # Any shift touching this day - one that started the night
            # before and ran into it counts too.
            if open_in.local_date == d or p.local_date == d:
                pairs.append((open_in.at, p.at))
            open_in = None
    return {"state": state, "workedMin": int(summ.get("workedMin") or 0),
            "firstIn": ins[0].at if ins else "", "lastOut": outs[-1].at if outs else "",
            "openIn": ins[-1].at if state == "needs_out" and ins else "",
            "loneOut": outs[0].at if state == "needs_in" and outs else "",
            "pairs": pairs}


def _add_time_lock(db: Session, email: str, d: str, actor: str) -> str:
    """Why this day cannot take time right now ('' when it can)."""
    try:
        _guard_not_finalized(db, email, d)
        _guard_review(db, email, d, actor, dry_run=True)
    except HTTPException as e:
        return str(e.detail)
    return ""


def _usual_hours(db: Session, email: str) -> Optional[dict]:
    """The person's usual shift (their assigned preset), for prefilling."""
    a = db.query(ShiftAssignment).filter(ShiftAssignment.employee_email == email).first()
    if not a or not a.shift_id:
        return None
    s = db.query(Shift).filter(Shift.id == a.shift_id).first()
    if not s:
        return None
    days = [int(x) for x in str(s.days or "").split(",") if x.strip().isdigit()]
    return {"start": s.start_hhmm or "09:00", "end": s.end_hhmm or "17:00",
            "breakMin": int(getattr(s, "break_min", 0) or 0), "days": days,
            "timezone": s.timezone or "", "name": s.name or ""}


@router.get("/add-time/days")
def add_time_days(email: str, start: str, end: str, user: dict = Depends(require_team_write),
                  db: Session = Depends(get_db)):
    """One row per day of [start, end] for the Add Time picker: what the day
    holds, whether it is locked, the published shift or usual hours to
    prefill from, and approved time off / a company holiday to warn about."""
    em = _add_time_scope(db, user, email)
    try:
        d0, d1 = date.fromisoformat(start[:10]), date.fromisoformat(end[:10])
    except ValueError:
        raise HTTPException(400, "start and end must be YYYY-MM-DD")
    if d1 < d0:
        d0, d1 = d1, d0
    if (d1 - d0).days >= 62:
        raise HTTPException(400, "Pick a range of two months or less.")
    shifts = {r.work_date: r for r in db.query(ScheduledShift)
              .filter(ScheduledShift.employee_email == em, ScheduledShift.published == 1,
                      ScheduledShift.work_date >= d0.isoformat(), ScheduledShift.work_date <= d1.isoformat()).all()}
    offs = (db.query(TimeOffRequest)
            .filter(TimeOffRequest.employee_email == em, TimeOffRequest.status == "approved",
                    TimeOffRequest.start_date <= d1.isoformat(), TimeOffRequest.end_date >= d0.isoformat()).all())
    holidays = _company_holidays_for_employee(db, em, d0.isoformat(), d1.isoformat())
    usual = _usual_hours(db, em)
    out = []
    d = d0
    while d <= d1:
        ds = d.isoformat()
        st = _add_time_day_state(db, em, ds)
        sh = shifts.get(ds)
        off = next((o for o in offs if (o.start_date or "") <= ds <= (o.end_date or "")), None)
        usual_today = usual if usual and (not usual["days"] or d.isoweekday() in usual["days"]) else None
        out.append({
            "date": ds, **{k: v for k, v in st.items() if k != "pairs"},
            "locked": _add_time_lock(db, em, ds, user["email"]),
            "shift": ({"start": sh.start_hhmm, "end": sh.end_hhmm, "breakMin": int(getattr(sh, "break_min", 0) or 0),
                       "label": sh.label or ""} if sh else None),
            "usual": ({"start": usual_today["start"], "end": usual_today["end"], "breakMin": usual_today["breakMin"]}
                      if usual_today else None),
            "timeOff": (off.type or "other") if off else "",
            "holiday": (holidays.get(ds) or {}).get("name", ""),
        })
        d += timedelta(days=1)
    return {"email": em, "name": _display_name(db, em), "days": out,
            "timezone": (usual or {}).get("timezone", "")}


def _add_time_plan(db: Session, em: str, body: AddTimeIn, actor: str) -> list:
    """Judge every requested day: what will be written, or why it is skipped."""
    seen, plan, extra = set(), [], []
    now = datetime.now(timezone.utc)
    for day in sorted(body.days, key=lambda x: x.date or ""):
        ds = (day.date or "")[:10]
        try:
            date.fromisoformat(ds)
        except ValueError:
            raise HTTPException(400, f"Bad date: {day.date!r}")
        if ds in seen:
            continue
        seen.add(ds)
        row = {"date": ds, "action": "skip", "reason": "", "inAt": "", "outAt": "", "breakMin": 0, "minutes": 0}
        plan.append(row)
        st = _add_time_day_state(db, em, ds)
        row["state"] = st["state"]
        lock = _add_time_lock(db, em, ds, actor)
        if lock:
            row["reason"] = lock
            continue
        if st["state"] == "live":
            row["reason"] = "On the clock right now - the shift has not ended."
            continue
        t_in, t_out = _parse_iso(day.in_at), _parse_iso(day.out_at)
        tz = int(day.tz_offset_min if day.tz_offset_min is not None else (body.tz_offset_min or 0))
        row["tz"] = tz
        if st["state"] == "needs_out":
            if not t_out:
                row["reason"] = "This day needs a clock-out time."
                continue
            open_in = _parse_iso(st["openIn"])
            if open_in and t_out <= open_in:
                row["reason"] = f"The clock-out must be after the open clock-in ({_fmt_local(st['openIn'], tz)})."
                continue
            if open_in and (t_out - open_in) > timedelta(hours=16):
                row["reason"] = "A shift longer than 16 hours cannot be closed in one go."
                continue
            if _local_date(day.out_at, tz) not in (ds, (date.fromisoformat(ds) + timedelta(days=1)).isoformat()):
                row["reason"] = "The clock-out is not on this date (or the next morning) in the employee's time zone."
                continue
            row.update(action="fill_out", inAt=st["openIn"], outAt=day.out_at[:19],
                       minutes=int((t_out - open_in).total_seconds() // 60) if open_in else 0)
            writes = [("out", day.out_at[:19])]
        elif st["state"] == "needs_in":
            if not t_in:
                row["reason"] = "This day needs a clock-in time."
                continue
            lone_out = _parse_iso(st["loneOut"])
            if lone_out and t_in >= lone_out:
                row["reason"] = f"The clock-in must be before the clock-out ({_fmt_local(st['loneOut'], tz)})."
                continue
            if lone_out and (lone_out - t_in) > timedelta(hours=16):
                row["reason"] = "A shift longer than 16 hours cannot be added in one go."
                continue
            if _local_date(day.in_at, tz) != ds:
                row["reason"] = "The clock-in is not on this date in the employee's time zone."
                continue
            row.update(action="fill_in", inAt=day.in_at[:19], outAt=st["loneOut"],
                       minutes=int((lone_out - t_in).total_seconds() // 60) if lone_out else 0)
            writes = [("in", day.in_at[:19])]
        else:
            if st["state"] == "has_time" and not day.force:
                row["reason"] = f"Already has {st['workedMin'] // 60}h {st['workedMin'] % 60:02d}m - add anyway to put a second shift on this day."
                continue
            if not t_in or not t_out:
                row["reason"] = "Both a clock-in and a clock-out time are needed."
                continue
            if t_out <= t_in:
                row["reason"] = "The clock-out must be after the clock-in."
                continue
            if (t_out - t_in) > timedelta(hours=16):
                row["reason"] = "A shift longer than 16 hours cannot be added in one go."
                continue
            if _local_date(day.in_at, tz) != ds:
                row["reason"] = "The clock-in is not on this date in the employee's time zone."
                continue
            # Shifts already on the card, and ones planned earlier in this batch.
            planned = [(a.at, b.at) for a, b in zip(extra, extra[1:]) if a.kind == "in" and b.kind == "out"]
            clash = next((pr for pr in st.get("pairs", []) + planned
                          if (_parse_iso(pr[0]) or t_in) < t_out and (_parse_iso(pr[1]) or t_out) > t_in), None)
            if clash:
                row["reason"] = f"It overlaps the time already on this day ({_fmt_local(clash[0], tz)} - {_fmt_local(clash[1], tz)})."
                continue
            brk = max(0, int(day.break_min or 0))
            writes = [("in", day.in_at[:19])]
            if brk:
                b0 = _parse_iso(day.break_start_at) or (t_in + (t_out - t_in) / 2 - timedelta(minutes=brk // 2))
                b1 = b0 + timedelta(minutes=brk)
                if b0 <= t_in or b1 >= t_out:
                    row["reason"] = "The break has to sit inside the shift."
                    continue
                writes += [("break_start", b0.strftime("%Y-%m-%dT%H:%M:%S")), ("break_end", b1.strftime("%Y-%m-%dT%H:%M:%S"))]
            writes.append(("out", day.out_at[:19]))
            row.update(action="add", inAt=day.in_at[:19], outAt=day.out_at[:19], breakMin=brk,
                       minutes=int((t_out - t_in).total_seconds() // 60) - brk)
        # Every punch is dated by its own time (an overnight clock-out lands
        # on the next local day), the same as every other write path.
        writes = [(k, at, _local_date(at, tz)) for k, at in writes]
        # A punch that lands on the next day (an overnight clock-out) must
        # not slip into a period that is locked there.
        later = next((lk for lk in (_add_time_lock(db, em, ld, actor) for _, _, ld in writes if ld != ds) if lk), "")
        if later:
            row.update(action="skip", reason=later, minutes=0)
            continue
        if any((_parse_iso(at) or now) > now + timedelta(minutes=5) for _, at, _ in writes):
            # It would be their "last punch" and jam the clock until then (manager_add_punch).
            row.update(action="skip", reason="The shift would end in the future.", minutes=0)
            continue
        mine = []
        try:
            for kind, at, ld in writes:
                if kind in ("in", "out"):
                    _guard_punch_order(db, em, kind=kind, at=at, local_date=ld, extra=extra + mine)
                mine.append(SimpleNamespace(id=f"new-{ds}-{kind}", kind=kind, at=at, local_date=ld))
        except HTTPException as e:
            row.update(action="skip", reason=str(e.detail), minutes=0)
            continue
        row["writes"] = writes
        extra += mine
    return plan


@router.post("/add-time")
def add_time(body: AddTimeIn, user: dict = Depends(require_team_write), db: Session = Depends(get_db)):
    """Write the days the plan admits. `dry_run` answers with the plan only -
    the modal's preview, so what is shown is exactly what will be written."""
    em = _add_time_scope(db, user, body.employee_email)
    _refuse_own_time(user, em, _OWN_EDIT)
    reason = (body.reason or "").strip()
    if len(reason) < 3:
        raise HTTPException(400, "Say why this time is being added - it goes on every punch.")
    if not body.days:
        raise HTTPException(400, "Pick at least one day.")
    if len(body.days) > _ADD_TIME_MAX_DAYS:
        raise HTTPException(400, f"Add at most {_ADD_TIME_MAX_DAYS} days at a time.")
    if not body.dry_run:
        _lock_time_sheet(db, em)   # judge and write against committed punches only
    plan = _add_time_plan(db, em, body, user["email"])
    doing = [r for r in plan if r["action"] != "skip"]
    total = sum(r["minutes"] for r in doing)
    public = [{k: v for k, v in r.items() if k not in ("writes", "tz")} for r in plan]
    if body.dry_run:
        return {"dryRun": True, "days": public, "added": len(doing), "totalMin": total}
    if not doing:
        return {"batchId": "", "days": public, "added": 0, "totalMin": 0}
    batch_id = str(uuid.uuid4())
    now = _now_iso()
    cat = (body.category or "").strip()[:80]
    # For real this time (the plan only asked): an approved or signing card reopens.
    for ld in sorted({d for r in doing for d in (r["date"], *(ld for _, _, ld in r["writes"]))}):
        _guard_review(db, em, ld, user["email"])
    _sick = {r["date"][:4]: (r["date"], _open_sick(db, em, r["date"])) for r in doing}
    for r in doing:
        for kind, at, ld in r["writes"]:
            db.add(TimePunch(id=str(uuid.uuid4()), employee_email=em, kind=kind, at=at,
                             local_date=ld, tz_offset_min=r.get("tz", int(body.tz_offset_min or 0)), geo_status="no_location",
                             note=reason[:300], source="manual", category=cat if kind == "in" else "",
                             created_by=user["email"], created_at=now, batch_id=batch_id))
    db.flush()
    for _d, _was in _sick.values():
        _guard_sick_left(db, em, _d, _was)
    dates = ", ".join(_us_day(r["date"]) for r in doing)
    hrs = f"{total // 60}h {total % 60:02d}m"
    n = len(doing)
    if em != user["email"]:
        _tell_employee_timecard(db, em, doing[0]["date"],
                                f"{hrs} over {n} day{'' if n == 1 else 's'} ({dates}) was added by a manager: {reason[:200]}")
    _notify_timecard_change(
        db, employee_email=em, actor_email=user["email"], local_date=doing[0]["date"],
        body=f"{_display_name(db, user['email'])} added {hrs} over {n} day{'' if n == 1 else 's'} ({dates}) "
             f"to {_display_name(db, em)}'s time sheet: {reason[:200]}",
        ref_id=batch_id)
    # Workflows (Oct 28 2026): one event per batch, the person as subject.
    from workflows.packs._people import employee_row as _wf_person
    workflows.emit(db, "time.add_time_batch", subject=_wf_person(db, em), actor=user["email"],
                   extra={"batchId": batch_id, "source": "manager", "dates": [r["date"] for r in doing],
                          "minutes": total, "replaced": 0, "reason": reason[:300]})
    db.commit()
    return {"batchId": batch_id, "days": public, "added": n, "totalMin": total}


@router.post("/add-time/{batch_id}/undo")
def add_time_undo(batch_id: str, user: dict = Depends(require_team_write), db: Session = Depends(get_db)):
    """Void every punch an Add Time wrote together. Refused as a whole when any
    of its days has since been finalized or gone out for signature."""
    rows = db.query(TimePunch).filter(TimePunch.batch_id == batch_id, TimePunch.voided == 0).all()
    if not rows:
        raise HTTPException(404, "Nothing left to undo for this batch.")
    em = _add_time_scope(db, user, rows[0].employee_email)
    _lock_time_sheet(db, em)
    rows = (db.query(TimePunch).filter(TimePunch.batch_id == batch_id, TimePunch.voided == 0)
            .populate_existing().all())      # as they are now that nobody else can change them
    if not rows:
        raise HTTPException(404, "Nothing left to undo for this batch.")
    _refuse_own_time(user, em, _OWN_EDIT)
    if batch_id.startswith(_DUP_PREFIX):
        # HR's Add Time From Record (Oct 27 2026) may have replaced punches -
        # only its own undo brings those back.
        raise HTTPException(403, "This time was added by HR from a record - undo it from there.")
    for ds in sorted({r.local_date for r in rows}):
        _guard_not_finalized(db, em, ds)
        _guard_review(db, em, ds, user["email"])
    now = _now_iso()
    for r in rows:
        r.voided = 1
        r.adjusted_by = user["email"]
        r.adjusted_at = now
        r.adjust_note = "Undo of Add Time"
    dates = ", ".join(_us_day(d) for d in sorted({r.local_date for r in rows}))
    if em != user["email"]:
        _tell_employee_timecard(db, em, rows[0].local_date,
                                f"The time a manager added for {dates} was taken back.")
    _notify_timecard_change(db, employee_email=em, actor_email=user["email"], local_date=rows[0].local_date,
                            body=f"{_display_name(db, user['email'])} undid the time added to {_display_name(db, em)}'s time sheet for {dates}.",
                            ref_id=batch_id)
    db.commit()
    return {"voided": len(rows)}


# ── Add Time From Record (Neil, Oct 27 2026; was Duplicate Day) ─────────────
# "We need an option for HR to rapidly add time to a time sheet that wasn't
# done through Nexus. Should be able to replicate a specific day across a
# period of days. HR/Global Admin only." A paper time sheet (or any record
# kept outside Nexus) keyed in fast: HR fills in one day - or picks one
# already on the card - as the template, lays it over any range of up to 62
# days (All Working Days: the person's shift days - shift_expect, the one
# rule - else Monday to Friday, never a holiday or approved full-day time
# off; All Days; or picked days), and then reviews one row per day, each
# editable on its own (times, breaks, Sick Day / Vacation, Off). The rows
# travel as `rows`, every day explicit; the older template request (one
# template for every target, `mode` / `targets`) still works.
#
# HR only: hr_access.is_hr_for, the ONE scoped HR rule (the company's HR
# contact; an administrator / owner / Global Admin or a Full People grant
# whose scope covers the person; never the manager tier, never on their own
# card) - enforced on every route here; a plain manager keeps Add Time.
# Built on Add Time: the same day state, the same finalized / review lock
# (guard_edit - HR's override line, so a card out for signature comes back
# for the employee to sign the updated version), the same overlap and punch
# order checks, a dry run that IS the preview, a person lock on the write.
# A day that already has punches is skipped unless its row says Replace;
# the punches it replaces are voided (kept for audit) and carry the batch
# (replaced_by_batch), so the batch's one Undo restores them. Every punch
# written carries entry_source 'hr_record' and the batch id; the batch row
# (time_entry_batches) holds the reason, the range and the source document
# (the scanned paper sheet - private hr-docs bucket, HR opens it through a
# five-minute signed link). The employee sees "Entered By HR From Record"
# and the reason on the card and in the Time Sheet PDF, never the document.

_DUP_PREFIX = "dup-"
_RECORD_MAX_DAYS = 62                  # a range of two months or less
_RECORD_SOURCE = "hr_record"
_RECORD_DOC_DIR = "time-records"       # hr-docs/<dir>/<employee>/<uuid>-<name>
_RECORD_DOC_MAX = 15 * 1024 * 1024


def _record_doc_type(data: bytes) -> str:
    """The stored type of a source document, from its own first bytes - never
    the client's header: a PDF or a raster picture only (an SVG or HTML file
    could run script when HR opens it)."""
    head = data[:16]
    if head.startswith(b"%PDF-"):
        return "application/pdf"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:8] == b"ftyp" and head[8:12] in (b"heic", b"heix", b"hevc", b"heim", b"heis", b"mif1", b"msf1"):
        return "image/heic"
    return ""


def _record_doc_dir(em: str) -> str:
    """The person's staging folder (an email made path-safe)."""
    return f"{_RECORD_DOC_DIR}/{re.sub(r'[^a-z0-9@._-]', '_', (em or '').lower())}/"


class DupBreak(BaseModel):
    start_at: str = ""             # UTC ISO
    end_at: str = ""               # UTC ISO


class RecordRow(BaseModel):
    """One day of the review grid, as HR left it."""
    date: str                      # the employee's local date, YYYY-MM-DD
    kind: str = "work"             # work (a shift; Sick Day / Vacation by its category) | off
    in_at: str = ""                # UTC ISO
    out_at: str = ""               # UTC ISO
    breaks: List[DupBreak] = []
    category: Optional[str] = ""   # job / leave type on the clock-in ("Sick Day", "Vacation"...)
    replace: bool = False          # the day's punches give way to this row
    tz_offset_min: Optional[int] = None   # this day's own offset (DST can differ across a range)


class DuplicateDayIn(BaseModel):
    employee_email: str
    reason: str
    source_date: str = ""          # copy this day's punches as they are, or...
    fill_date: str = ""            # ...the local date the typed times below are on
    in_at: str = ""                # UTC ISO
    out_at: str = ""               # UTC ISO
    breaks: List[DupBreak] = []
    category: Optional[str] = ""   # job / leave type on the clock-in ("Sick Day", "Vacation"...)
    mode: str = "days"             # days (the picked `targets`) | working | all (of start..end)
    targets: List[str] = []
    start: str = ""
    end: str = ""
    replace: bool = False          # overwrite days that already have punches
    tz_offset_min: Optional[int] = 0          # the zone the times were typed in (JS getTimezoneOffset)
    tz_offsets: Optional[dict] = None         # {date: offset} for each target (DST can differ)
    dry_run: bool = False
    # Add Time From Record: every day explicit (the review grid) - then no
    # template and no mode; start / end are the record's range.
    rows: List[RecordRow] = []
    source_doc_path: str = ""      # from POST /duplicate-day/source-doc
    source_doc_name: str = ""


def _require_hr_for(db: Session, user: dict, em: str) -> None:
    import hr_access   # the ONE scoped HR rule - inside the caller's HR scope
    if not hr_access.is_hr_for(db, user.get("email") or "", em):
        raise HTTPException(403, "Add Time From Record is for HR - the company's HR contact, an administrator "
                                 "or a Full HR grant. Use Add Time instead.")


def _record_who(db: Session, user: dict, email: str) -> str:
    """The person, checked the way every route here checks them."""
    em = _add_time_scope(db, user, email)
    _refuse_own_time(user, em, _OWN_EDIT)
    _require_hr_for(db, user, em)
    return em


def _dup_groups(punches: list) -> list:
    """The punches as shifts, in time order: a clock-in opens one, its breaks
    and the clock-out that closes it join it; a punch with no open clock-in
    is a group of its own. A group belongs to its FIRST punch's day, so an
    overnight shift's clock-out stays with the day it started."""
    groups, cur = [], None
    for p in sorted(punches, key=lambda x: (x.at or "", x.created_at or "")):
        if p.kind == "in":
            cur = [p]
            groups.append(cur)
        elif cur is not None:
            cur.append(p)
            if p.kind == "out":
                cur = None
        else:
            groups.append([p])
    return groups


def _dup_well_formed(kinds: list) -> bool:
    """in, (break_start, break_end)*, out."""
    if len(kinds) < 2 or kinds[0] != "in" or kinds[-1] != "out":
        return False
    mid = kinds[1:-1]
    return len(mid) % 2 == 0 and all(mid[i] == "break_start" and mid[i + 1] == "break_end"
                                     for i in range(0, len(mid), 2))


def _dup_minutes(at: str, tz: int, day: str) -> int:
    """Minutes from `day`'s local midnight to the UTC instant `at`."""
    t = _parse_iso(at)
    return int(((t - timedelta(minutes=int(tz or 0))).replace(tzinfo=None)
                - datetime.fromisoformat(day)).total_seconds() // 60)


def _dup_template(db: Session, em: str, body: DuplicateDayIn) -> tuple:
    """(source day, [shift]) where a shift is [{kind, min, category}] - the
    day to copy as wall-clock minutes from its local midnight."""
    src = (body.source_date or "")[:10]
    if src:
        try:
            d0 = date.fromisoformat(src)
        except ValueError:
            raise HTTPException(400, f"Bad date: {body.source_date!r}")
        around = _live_punches(db, em, (d0 - timedelta(days=1)).isoformat(), (d0 + timedelta(days=1)).isoformat())
        groups = [g for g in _dup_groups(around) if g[0].local_date == src]
        if not groups:
            raise HTTPException(400, f"{_us_day(src)} has no punches to copy.")
        if any(not _dup_well_formed([p.kind for p in g]) for g in groups):
            raise HTTPException(400, f"{_us_day(src)} has an open shift, a break with no end or a stray punch - "
                                     "fix that day first, then copy it.")
        shifts = [[{"kind": p.kind, "min": _dup_minutes(p.at, p.tz_offset_min or 0, src),
                    "category": (p.category or "") if p.kind == "in" else ""} for p in g] for g in groups]
        return src, shifts
    fill = (body.fill_date or "")[:10]
    try:
        date.fromisoformat(fill)
    except ValueError:
        raise HTTPException(400, "Pick the day to copy, or fill in the day's times.")
    tz = int(body.tz_offset_min or 0)
    t_in, t_out = _parse_iso(body.in_at), _parse_iso(body.out_at)
    if not t_in or not t_out:
        raise HTTPException(400, "Both a clock-in and a clock-out time are needed.")
    if t_out <= t_in:
        raise HTTPException(400, "The clock-out must be after the clock-in.")
    if (t_out - t_in) > timedelta(hours=16):
        raise HTTPException(400, "A shift longer than 16 hours cannot be copied.")
    cat = (body.category or "").strip()[:80]
    shift = [{"kind": "in", "min": _dup_minutes(body.in_at, tz, fill), "category": cat}]
    last = t_in
    for b in sorted(body.breaks or [], key=lambda x: x.start_at or ""):
        b0, b1 = _parse_iso(b.start_at), _parse_iso(b.end_at)
        if not b0 or not b1 or b1 <= b0 or b0 <= last or b1 >= t_out:
            raise HTTPException(400, "Each break has to sit inside the shift, after the one before it.")
        shift += [{"kind": "break_start", "min": _dup_minutes(b.start_at, tz, fill), "category": ""},
                  {"kind": "break_end", "min": _dup_minutes(b.end_at, tz, fill), "category": ""}]
        last = b1
    shift.append({"kind": "out", "min": _dup_minutes(body.out_at, tz, fill), "category": ""})
    return fill, [shift]


def _dup_hhmm(m: int) -> str:
    """Template minutes as a wall-clock 'HH:MM' (+1 day past midnight)."""
    return f"{(m // 60) % 24:02d}:{m % 60:02d}" + (" +1" if m >= 1440 else "")


def _dup_template_public(shifts: list) -> list:
    out = []
    for s in shifts:
        brks = [[_dup_hhmm(s[i]["min"]), _dup_hhmm(s[i + 1]["min"])] for i in range(1, len(s) - 1, 2)]
        out.append({"in": _dup_hhmm(s[0]["min"]), "out": _dup_hhmm(s[-1]["min"]), "breaks": brks,
                    "category": s[0].get("category") or "",
                    "minutes": s[-1]["min"] - s[0]["min"] - sum(s[i + 1]["min"] - s[i]["min"] for i in range(1, len(s) - 1, 2))})
    return out


def _dup_working(db: Session, em: str, d0: date, d1: date) -> tuple:
    """(the working days of d0..d1, {date: why it is not one}) - the person's
    shift days (shift_expect, the one rule) when they have a schedule, else
    Monday to Friday; never a company holiday or approved full-day time off."""
    import shift_expect
    holidays = _company_holidays_for_employee(db, em, d0.isoformat(), d1.isoformat())
    offs = (db.query(TimeOffRequest)
            .filter(TimeOffRequest.employee_email == em, TimeOffRequest.status == "approved",
                    TimeOffRequest.start_date <= d1.isoformat(), TimeOffRequest.end_date >= d0.isoformat()).all())
    # Someone with no shift on the schedule and no usual hours works Monday
    # to Friday (the standard week the Workforce Scorecard falls back on).
    has_schedule = bool(db.query(ShiftAssignment.id).filter(ShiftAssignment.employee_email == em,
                                                            ShiftAssignment.shift_id != "").first()) \
        or bool(db.query(ScheduledShift.id).filter(ScheduledShift.employee_email == em, ScheduledShift.published == 1,
                                                   ScheduledShift.work_date >= d0.isoformat(),
                                                   ScheduledShift.work_date <= d1.isoformat()).first())
    works, left_out = set(), {}
    for i in range((d1 - d0).days + 1):
        dd = d0 + timedelta(days=i)
        ds = dd.isoformat()
        if ds in holidays:
            left_out[ds] = f"Holiday - {holidays[ds].get('name') or 'company holiday'}."
            continue
        off = next((o for o in offs if (o.start_date or "") <= ds <= (o.end_date or "")
                    and not (getattr(o, "start_time", "") or getattr(o, "end_time", ""))), None)
        if off:
            left_out[ds] = f"Approved time off ({(off.type or 'other').replace('_', ' ').title()})."
            continue
        if (shift_expect.expected_start(db, em, dd) is not None) if has_schedule else dd.weekday() < 5:
            works.add(ds)
    return works, left_out


def _record_range(start: str, end: str) -> tuple:
    try:
        d0, d1 = date.fromisoformat((start or "")[:10]), date.fromisoformat((end or "")[:10])
    except (TypeError, ValueError):
        raise HTTPException(400, "start and end must be YYYY-MM-DD")
    if d1 < d0:
        raise HTTPException(400, "The range ends before it starts.")
    if (d1 - d0).days >= _RECORD_MAX_DAYS:
        raise HTTPException(400, f"Pick a range of {_RECORD_MAX_DAYS} days or less.")
    return d0, d1


def _dup_targets(db: Session, em: str, body: DuplicateDayIn, source: str) -> tuple:
    """([target date], {date: why it is left out}) for the request's mode."""
    mode = (body.mode or "days").strip().lower()
    if mode == "days":
        out = []
        for t in body.targets or []:
            ds = (t or "")[:10]
            try:
                date.fromisoformat(ds)
            except ValueError:
                raise HTTPException(400, f"Bad date: {t!r}")
            if ds not in out:
                out.append(ds)
        if out and (date.fromisoformat(max(out)) - date.fromisoformat(min(out))).days >= _RECORD_MAX_DAYS:
            raise HTTPException(400, f"Pick days within {_RECORD_MAX_DAYS} days of each other.")
        return sorted(out), {}
    if mode not in ("working", "all"):
        raise HTTPException(400, "Copy onto picked days, All Working Days or All Days.")
    d0, d1 = _record_range(body.start, body.end)
    days = [(d0 + timedelta(days=i)).isoformat() for i in range((d1 - d0).days + 1)]
    days = [ds for ds in days if ds != source]
    if mode == "all":
        return days, {}
    works, left_out = _dup_working(db, em, d0, d1)
    return [ds for ds in days if ds in works], {ds: why for ds, why in left_out.items() if ds != source}


def _record_india_days(db: Session, em: str, dates: list) -> set:
    """The days the India Contractor policy credits (Full / Half / None from
    hours worked): its scope for the day's month (india_contractor_pay.scope -
    a fixed-pay contractor working in India, the company's switch on, the
    month on or after its start date) and a scheduled day (Monday to Friday,
    not a full company holiday)."""
    if not dates:
        return set()
    rr = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
    if rr is None or (getattr(rr, "pay_type", None) or "hourly") != "fixed":
        return set()
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == em).first()
    months = {ds[:7] for ds in dates}
    ok = {m for m in months if india_contractor_pay.scope(db, em, rr, f"{m}-01", emp=emp)}
    if not ok:
        return set()
    holidays = _company_holidays_for_employee(db, em, min(dates), max(dates))

    def scheduled(ds: str) -> bool:
        h = holidays.get(ds)
        return date.fromisoformat(ds).weekday() < 5 and (h is None or h.get("type") == "half_day")
    return {ds for ds in dates if ds[:7] in ok and scheduled(ds)}


def _record_credit(worked_min: int) -> str:
    return {2: "full", 1: "half", 0: "none"}[india_contractor_pay.work_halves(worked_min)]


def _record_row_shift(row: RecordRow, ds: str, tz: int) -> tuple:
    """([(kind, at, category)], why the row cannot be written) for one grid row."""
    t_in, t_out = _parse_iso(row.in_at), _parse_iso(row.out_at)
    if not t_in or not t_out:
        return [], "Both a clock-in and a clock-out time are needed."
    if t_out <= t_in:
        return [], "The clock-out must be after the clock-in."
    if (t_out - t_in) > timedelta(hours=16):
        return [], "A shift longer than 16 hours cannot be added in one go."
    fmt = "%Y-%m-%dT%H:%M:%S"
    if _local_date(t_in.strftime(fmt), tz) != ds:
        return [], "The clock-in is not on this date in the employee's time zone."
    cat = (row.category or "").strip()[:80]
    if row.breaks and _leave_class(cat):
        return [], f"A {cat} entry has no breaks - take them off, or make it Work."
    shift, last = [("in", t_in.strftime(fmt), cat)], t_in
    for b in sorted(row.breaks or [], key=lambda x: x.start_at or ""):
        b0, b1 = _parse_iso(b.start_at), _parse_iso(b.end_at)
        if not b0 or not b1 or b1 <= b0 or b0 <= last or b1 >= t_out:
            return [], "Each break has to sit inside the shift, after the one before it."
        shift += [("break_start", b0.strftime(fmt), ""), ("break_end", b1.strftime(fmt), "")]
        last = b1
    shift.append(("out", t_out.strftime(fmt), ""))
    return shift, ""


def _record_shift_minutes(shift: list) -> int:
    """Paid minutes of one planned shift: in to out, less its breaks."""
    ts = [_parse_iso(at) for _k, at, _c in shift]
    total = (ts[-1] - ts[0]).total_seconds()
    total -= sum((ts[i + 1] - ts[i]).total_seconds() for i in range(1, len(ts) - 1, 2))
    return int(total // 60)


def _sim_punch(em: str, pid: str, kind: str, at: str, local_date: str, tz: int, category: str) -> TimePunch:
    """A planned punch for reading the day as the card will (never stored -
    not added to any session), like _projected_out."""
    return TimePunch(id=pid, employee_email=em, kind=kind, at=at, original_at="", local_date=local_date,
                     tz_offset_min=tz, lat="", lng="", accuracy_m=0, geo_status="no_location", work_site_id="",
                     work_site_name="", distance_m=0, source="manual", note="", adjusted_by="",
                     adjusted_at="", adjust_note="", voided=0, category=category if kind == "in" else "",
                     created_by="", created_at="", pending_at="", edit_reason="", edited_by="", edited_at="",
                     edit_status="", edit_reviewed_by="", edit_reviewed_at="", site_set_by="", batch_id="",
                     entry_source=_RECORD_SOURCE)


def _dup_judge(db: Session, em: str, items: list, actor: str, *, replace_hint: str) -> list:
    """Judge every day: what will be written (and replaced), or why it is
    skipped. An item: {date, tz, replace, off, shifts: [[(kind, at, category)]],
    why}. `why` = the row cannot be written whatever the day holds (checked
    after the day's own state, so a locked day says it is locked)."""
    today = _employee_today(db, em)
    now = datetime.now(timezone.utc)
    live_day = _clocked_in_now(db, em)
    pending = {r.local_date for r in db.query(PunchRequest.local_date)
               .filter(PunchRequest.employee_email == em, PunchRequest.status == "pending").all()}
    rmin, bcfg = _round_min(db, em), _break_cfg_for(db, em)
    india = _record_india_days(db, em, [it["date"] for it in items])
    planned = []   # (start, end) of shifts already planned in this batch
    replaced_ids = set()   # punches this batch replaces on the days planned so far
    plan = []
    for it in sorted(items, key=lambda x: x["date"]):
        ds, tz = it["date"], it["tz"]
        row = {"date": ds, "action": "skip", "reason": "", "minutes": 0, "existingMin": 0, "replaces": 0,
               "workedMin": 0}
        plan.append(row)
        if it.get("source"):
            row["reason"] = "This is the day being copied."
            continue
        if ds > today:
            row["reason"] = "This day has not happened yet."
            continue
        lock = _add_time_lock(db, em, ds, actor)
        if lock:
            row["reason"] = lock
            continue
        if live_day == ds:
            row["reason"] = "On the clock right now - the shift has not ended."
            continue
        d0 = date.fromisoformat(ds)
        around = _live_punches(db, em, (d0 - timedelta(days=1)).isoformat(), (d0 + timedelta(days=1)).isoformat())
        groups = _dup_groups(around)
        mine = [g for g in groups if g[0].local_date == ds]
        # A shift this batch replaces on an earlier target is not "kept".
        others = [g for g in groups if g[0].local_date != ds and not any(p.id in replaced_ids for p in g)]
        row["existingMin"] = int(_day_summaries(around, rmin, break_cfg=bcfg).get(ds, {}).get("workedMin") or 0)
        replaced = [p for g in mine for p in g]
        if replaced and not it["replace"]:
            row["reason"] = (f"Already has punches ({row['existingMin'] // 60}h {row['existingMin'] % 60:02d}m) - "
                             f"{replace_hint}")
            continue
        if replaced and ds in pending:
            row["reason"] = "A punch fix request on this day is waiting for a decision - decide it first."
            continue
        if it.get("why"):
            row["reason"] = it["why"]
            continue
        shifts = it["shifts"] if not it.get("off") else []
        writes = [(k, at, _local_date(at, tz), c) for s in shifts for k, at, c in s]
        if it.get("off") and not replaced:
            row["action"] = "off"     # nothing on the day, nothing to write
            continue
        spans = [(_parse_iso(s[0][1]), _parse_iso(s[-1][1])) for s in shifts]
        if any(e > now for _s, e in spans):
            row["reason"] = "The shift would end in the future."
            continue
        # What stays on the card around it: shifts that began on another day
        # (a night shift running into this one) and this batch's own.
        kept = [(_parse_iso(g[0].at), _parse_iso(g[-1].at)) for g in others if g[0].kind == "in" and g[-1].kind == "out"]
        clash = next(((a, b) for (a, b) in kept + planned for (s0, s1) in spans if a and b and a < s1 and b > s0), None)
        if clash:
            row["reason"] = (f"It overlaps a shift already there ({_fmt_local(clash[0].strftime('%Y-%m-%dT%H:%M:%S'), tz)} - "
                             f"{_fmt_local(clash[1].strftime('%Y-%m-%dT%H:%M:%S'), tz)}).")
            continue
        # A punch written to - or replaced on - another day (an overnight
        # clock-out) must not slip into a period that is locked there.
        other_days = sorted(({w[2] for w in writes} | {p.local_date for p in replaced}) - {ds})
        later = next((lk for lk in (_add_time_lock(db, em, od, actor) for od in other_days) if lk), "")
        if later:
            row["reason"] = later
            continue
        if not replaced:
            # The same punch-order check a single added punch gets.
            try:
                extra = []
                for kind, at, ld, _c in writes:
                    if kind in ("in", "out"):
                        _guard_punch_order(db, em, kind=kind, at=at, local_date=ld, extra=extra)
                    extra.append(SimpleNamespace(id=f"new-{ds}-{kind}-{at}", kind=kind, at=at, local_date=ld))
            except HTTPException as e:
                row["reason"] = str(e.detail)
                continue
        # The day as the card will read it: what stays, plus what is written.
        gone = {p.id for p in replaced}
        sim = [p for p in around if p.id not in gone] + [
            _sim_punch(em, f"sim-{ds}-{i}", k, at, ld, tz, c) for i, (k, at, ld, c) in enumerate(writes)]
        worked = int(_day_summaries(sorted(sim, key=lambda p: p.at or ""), rmin, break_cfg=bcfg)
                     .get(ds, {}).get("workedMin") or 0)
        classes = {_leave_class(s[0][2]) for s in shifts} or {""}
        row.update(action=("clear" if it.get("off") else "replace") if replaced else "add", replaces=len(replaced),
                   minutes=sum(_record_shift_minutes(s) for s in shifts), workedMin=worked)
        if writes:
            row.update(inAt=writes[0][1], outAt=writes[-1][1])
        if ds in india:
            # Sick / Vacation fill the day from the paid balance; Personal is
            # unpaid (india_contractor_pay.PAID_LEAVE); work is credited by hours.
            row["credit"] = (("leave" if classes <= {"sick", "vacation"} else "none") if "" not in classes
                             else _record_credit(worked))
        row["_writes"], row["_tz"], row["_replaced"] = writes, tz, replaced
        row["_days"] = sorted({ds, *other_days})
        planned += spans
        replaced_ids |= gone
    return plan


def _dup_plan(db: Session, em: str, body: DuplicateDayIn, actor: str) -> tuple:
    """(source, template, plan): every target judged - what will be written
    (and replaced), or why it is skipped."""
    if body.rows:
        return "", [], _record_plan(db, em, body, actor)
    source, shifts = _dup_template(db, em, body)
    targets, left_out = _dup_targets(db, em, body, source)
    if len(targets) > _RECORD_MAX_DAYS:
        raise HTTPException(400, f"Copy onto at most {_RECORD_MAX_DAYS} days at a time.")
    if not targets and not left_out:
        raise HTTPException(400, "Pick at least one day to copy onto.")
    offsets = body.tz_offsets if isinstance(body.tz_offsets, dict) else {}
    items = []
    for ds in targets:
        tz = offsets.get(ds)
        try:
            tz = int(tz if tz is not None else (body.tz_offset_min or 0))
        except (TypeError, ValueError):
            tz = int(body.tz_offset_min or 0)
        midnight = datetime.fromisoformat(ds)
        laid = [[(p["kind"], (midnight + timedelta(minutes=p["min"] + tz)).strftime("%Y-%m-%dT%H:%M:%S"),
                  p.get("category") or "") for p in s] for s in shifts]
        items.append({"date": ds, "tz": tz, "replace": body.replace, "shifts": laid, "source": ds == source})
    plan = _dup_judge(db, em, items, actor, replace_hint="tick Replace Existing to overwrite them.")
    plan += [{"date": ds, "action": "skip", "reason": why, "minutes": 0, "existingMin": 0, "replaces": 0,
              "workedMin": 0} for ds, why in left_out.items()]
    plan.sort(key=lambda r: r["date"])
    return source, shifts, plan


def _record_plan(db: Session, em: str, body: DuplicateDayIn, actor: str) -> list:
    """The review grid's rows, each judged on its own."""
    d0, d1 = _record_range(body.start, body.end)
    if len(body.rows) > _RECORD_MAX_DAYS:
        raise HTTPException(400, f"Add at most {_RECORD_MAX_DAYS} days at a time.")
    items, seen = [], set()
    for r in body.rows:
        ds = (r.date or "")[:10]
        try:
            dd = date.fromisoformat(ds)
        except ValueError:
            raise HTTPException(400, f"Bad date: {r.date!r}")
        if not d0 <= dd <= d1:
            raise HTTPException(400, f"{_us_day(ds)} is outside {_us_day(d0.isoformat())} - {_us_day(d1.isoformat())}.")
        if ds in seen:
            raise HTTPException(400, f"{_us_day(ds)} is in the list twice.")
        seen.add(ds)
        kind = (r.kind or "work").strip().lower()
        if kind not in ("work", "off"):
            raise HTTPException(400, "A day is Work, Sick Day, Vacation or Off.")
        try:
            tz = int(r.tz_offset_min if r.tz_offset_min is not None else (body.tz_offset_min or 0))
        except (TypeError, ValueError):
            tz = int(body.tz_offset_min or 0)
        shift, why = ([], "") if kind == "off" else _record_row_shift(r, ds, tz)
        items.append({"date": ds, "tz": tz, "replace": bool(r.replace), "off": kind == "off",
                      "shifts": [shift] if shift else [], "why": why})
    if not items:
        raise HTTPException(400, "Pick at least one day.")
    return _dup_judge(db, em, items, actor, replace_hint="pick Replace on the row to overwrite them.")


def _record_doc_ok(em: str, path: str) -> str:
    """A source document path staged for THIS person by the upload route."""
    p = (path or "").strip()
    if not p:
        return ""
    if not p.startswith(_record_doc_dir(em)) or ".." in p or "\\" in p:
        raise HTTPException(400, "That source document was not uploaded for this person.")
    return p[:500]


@router.get("/duplicate-day/days")
def record_days(email: str, start: str, end: str, user: dict = Depends(require_team_write),
                db: Session = Depends(get_db)):
    """The review grid's days: Add Time's day rows (state, worked minutes,
    lock, shift / usual hours, time off, holiday) plus what the grid needs -
    the day's punches as shifts (to copy a day or show what a Replace
    overwrites), a pending punch fix, whether All Working Days takes it, and
    whether the India Contractor policy credits it."""
    em = _record_who(db, user, email)
    d0, d1 = _record_range(start, end)
    base = add_time_days(em, d0.isoformat(), d1.isoformat(), user=user, db=db)
    works, left_out = _dup_working(db, em, d0, d1)
    around = _live_punches(db, em, (d0 - timedelta(days=1)).isoformat(), (d1 + timedelta(days=1)).isoformat())
    by_day = {}
    for g in _dup_groups(around):
        by_day.setdefault(g[0].local_date, []).append(
            {"wellFormed": _dup_well_formed([p.kind for p in g]),
             "punches": [{"kind": p.kind, "at": p.at, "category": (p.category or "") if p.kind == "in" else ""}
                         for p in g]})
    pending = {r.local_date for r in db.query(PunchRequest.local_date)
               .filter(PunchRequest.employee_email == em, PunchRequest.status == "pending",
                       PunchRequest.local_date >= d0.isoformat(), PunchRequest.local_date <= d1.isoformat()).all()}
    today = _employee_today(db, em)
    india = _record_india_days(db, em, [d["date"] for d in base["days"]])
    for d in base["days"]:
        ds = d["date"]
        d.update(shifts=by_day.get(ds, []), pendingFix=ds in pending, working=ds in works,
                 leftOut=left_out.get(ds, ""), future=ds > today, india=ds in india)
    return {**base, "start": d0.isoformat(), "end": d1.isoformat(), "today": today,
            "maxDays": _RECORD_MAX_DAYS,
            "india": ({"fullMin": india_contractor_pay.FULL_CREDIT_MIN, "halfMin": india_contractor_pay.HALF_CREDIT_MIN}
                      if india else None)}


@router.post("/duplicate-day/source-doc")
def record_source_doc(email: str, file: UploadFile = File(...), user: dict = Depends(require_team_write),
                      db: Session = Depends(get_db)):
    """Stage the record itself (the paper time sheet, scanned or photographed:
    a picture or a PDF) in the private hr-docs bucket; the batch saved after
    references it. HR only, for this person."""
    em = _record_who(db, user, email)
    data = file.file.read(_RECORD_DOC_MAX + 1)
    if not data:
        raise HTTPException(400, "That file is empty.")
    if len(data) > _RECORD_DOC_MAX:
        raise HTTPException(400, "File too large (max 15 MB).")
    ctype = _record_doc_type(data)
    if not ctype:
        raise HTTPException(400, "The source document is a picture (PNG, JPEG, GIF, WebP, HEIC) or a PDF.")
    safe = re.sub(r"[^a-zA-Z0-9._-]", "_", file.filename or "record")[:120]
    path = f"{_record_doc_dir(em)}{uuid.uuid4()}-{safe}"
    resp = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/{_DOC_BUCKET}/{path}",
                      headers={**_storage_headers(), "Content-Type": ctype},
                      content=data, timeout=60)
    if not resp.is_success:
        raise HTTPException(502, f"Storage upload failed: {resp.text[:200]}")
    return {"path": path, "name": (file.filename or safe)[:200]}


@router.get("/duplicate-day/{batch_id}/source-doc")
def record_source_doc_url(batch_id: str, user: dict = Depends(require_team_write), db: Session = Depends(get_db)):
    """A five-minute signed link to a batch's source document - HR for the
    person only (the employee reads the reason, not the document)."""
    b = db.query(TimeEntryBatch).filter(TimeEntryBatch.id == batch_id).first()
    if not b or not b.doc_path:
        raise HTTPException(404, "No source document")
    _record_who(db, user, b.employee_email)
    url = _signed_url(b.doc_path, _DOC_BUCKET, expires=300)
    if not url:
        raise HTTPException(502, "Could not open the source document")
    return {"url": url, "expiresIn": 300, "name": b.doc_name or ""}


def _record_batches(db: Session, em: str, batch_ids, with_doc: bool) -> list:
    """The batches behind a card's HR-entered punches, for its tag: the reason
    (the employee reads it), who and when, and - HR only - the document."""
    ids = sorted({b for b in batch_ids if b and b.startswith(_DUP_PREFIX)})
    if not ids:
        return []
    rows = (db.query(TimeEntryBatch)
            .filter(TimeEntryBatch.id.in_(ids), TimeEntryBatch.employee_email == em).all())
    return [{"id": b.id, "reason": b.reason or "", "by": _display_name(db, b.created_by or ""),
             "at": b.created_at or "", "start": b.range_start or "", "end": b.range_end or "",
             **({"docName": b.doc_name or "Source Document"} if with_doc and b.doc_path else {})}
            for b in rows]


def _card_record_batches(db: Session, user: dict, em: str, card: dict) -> None:
    """Hang the record batches on a computed card (see _record_batches)."""
    meta = card.get("punchMeta") or {}
    ids = {m.get("batchId") for m in meta.values() if m.get("entrySource") == _RECORD_SOURCE}
    if not ids:
        return
    import hr_access
    card["recordBatches"] = _record_batches(
        db, em, ids, with_doc=hr_access.is_hr_for(db, user.get("email") or "", em))


@router.post("/duplicate-day")
def duplicate_day(body: DuplicateDayIn, user: dict = Depends(require_team_write), db: Session = Depends(get_db)):
    """HR adds time from a record: the review grid's rows (`rows`), or one
    day copied onto others. `dry_run` answers with the plan only - the
    preview, so what is shown is exactly what will be written."""
    em = _record_who(db, user, body.employee_email)
    reason = (body.reason or "").strip()
    if len(reason) < 3:
        raise HTTPException(400, "Say why this time is being added - the employee reads it on every day.")
    doc_path = _record_doc_ok(em, body.source_doc_path)
    if not body.dry_run:
        _lock_time_sheet(db, em)   # judge and write against committed punches only
    source, shifts, plan = _dup_plan(db, em, body, user["email"])
    doing = [r for r in plan if r.get("_writes") is not None]
    total = sum(r["minutes"] for r in doing)
    public = [{k: v for k, v in r.items() if not k.startswith("_")} for r in plan]
    out = {"source": source, "template": _dup_template_public(shifts), "days": public,
           "added": sum(1 for r in doing if r["action"] in ("add", "replace")),
           "replaced": sum(1 for r in doing if r["action"] in ("replace", "clear")),
           "cleared": sum(1 for r in doing if r["action"] == "clear"), "totalMin": total}
    if body.dry_run:
        return {"dryRun": True, **out}
    if not doing:
        return {"batchId": "", **out}
    batch_id = _DUP_PREFIX + str(uuid.uuid4())
    now = _now_iso()
    days = sorted({d for r in doing for d in r["_days"]})
    first, last = doing[0]["date"], doing[-1]["date"]
    span = _us_day(first) if first == last else f"{_us_day(first)} - {_us_day(last)}"
    what = (f"copied {_us_day(source)} onto {len(doing)} day{'' if len(doing) == 1 else 's'}: {reason[:200]}"
            if source else f"added time from a record for {span}: {reason[:200]}")
    # The review lock again, for real this time: HR's change is logged on
    # the review (one line per pass) and a card out for signature comes back
    # for the employee to sign the updated version.
    import timesheet_review
    for ds in days:
        _guard_not_finalized(db, em, ds)
        timesheet_review.guard_edit(db, em, ds, user["email"], what=what)
    _sick = {ds[:4]: (ds, _open_sick(db, em, ds)) for ds in days}
    for r in doing:
        for p in r["_replaced"]:
            p.voided = 1
            p.adjusted_by = user["email"]
            p.adjusted_at = now
            p.adjust_note = f"Replaced by Add Time From Record: {reason[:250]}"
            p.replaced_by_batch = batch_id
        for kind, at, ld, cat in r["_writes"]:
            db.add(TimePunch(id=str(uuid.uuid4()), employee_email=em, kind=kind, at=at,
                             local_date=ld, tz_offset_min=r["_tz"], geo_status="no_location",
                             note=reason[:300], source="manual", category=cat[:80] if kind == "in" else "",
                             created_by=user["email"], created_at=now, batch_id=batch_id,
                             entry_source=_RECORD_SOURCE))
    db.flush()
    for _d, _was in _sick.values():
        _guard_sick_left(db, em, _d, _was)
    d0 = (body.start or first)[:10] if body.rows else min(days)
    d1 = (body.end or last)[:10] if body.rows else max(days)
    db.add(TimeEntryBatch(id=batch_id, employee_email=em, kind=_RECORD_SOURCE, reason=reason[:2000],
                          range_start=d0, range_end=d1, days=days, minutes=total,
                          doc_path=doc_path, doc_name=(body.source_doc_name or "").strip()[:200] if doc_path else "",
                          created_by=user["email"], created_at=now))
    db.add(AuditLog(timestamp=now, user_email=user["email"], user_role=user.get("role", "") or "",
                    action="Added time from a record", resource_type="time_entry_batches", resource_id=batch_id,
                    module="timeclock", kind="create",
                    details=json.dumps({"employee": em, "days": days, "minutes": total, "reason": reason[:300],
                                        "replaced": out["replaced"], "document": bool(doc_path)})[:4000]))
    hrs = f"{total // 60}h {total % 60:02d}m"
    rng = _us_day(d0) if d0 == d1 else f"{_us_day(d0)} - {_us_day(d1)}"
    # ONE notice to the employee per batch (its own key - never folded into
    # the day's other edits), with the reason.
    from notify_rollup import upsert_rollup
    upsert_rollup(db, recipient=em, key=f"tc-record:{batch_id}", title="HR Added Time From A Record",
                  line=f"HR added time for {rng} from a record ({hrs} over {len(doing)} "
                       f"day{'' if len(doing) == 1 else 's'}): {reason[:200]}",
                  action={"view": "timeclock", "sub": "timecard", "start": first},
                  company=notification_company(db, em))
    _notify_timecard_change(
        db, employee_email=em, actor_email=user["email"], local_date=first,
        body=f"{_display_name(db, user['email'])} (HR) added time from a record for {rng} to "
             f"{_display_name(db, em)}'s time sheet ({hrs}): {reason[:200]}",
        ref_id=batch_id)
    # Workflows (Oct 28 2026): one event per batch, the person as subject.
    from workflows.packs._people import employee_row as _wf_person
    workflows.emit(db, "time.add_time_batch", subject=_wf_person(db, em), actor=user["email"],
                   extra={"batchId": batch_id, "source": "record", "dates": days, "minutes": total,
                          "replaced": out["replaced"], "reason": reason[:300]})
    db.commit()
    return {"batchId": batch_id, **out}


@router.post("/duplicate-day/{batch_id}/undo")
def duplicate_day_undo(batch_id: str, user: dict = Depends(require_team_write), db: Session = Depends(get_db)):
    """Take a batch back as a whole: void every punch it wrote and bring back
    every punch it replaced. Refused as a whole when any of its days has
    since been finalized, or changed after it."""
    if not batch_id.startswith(_DUP_PREFIX):
        raise HTTPException(404, "Not an Add Time From Record batch.")
    rows = db.query(TimePunch).filter(TimePunch.batch_id == batch_id, TimePunch.voided == 0).all()
    gone = db.query(TimePunch).filter(TimePunch.replaced_by_batch == batch_id, TimePunch.voided == 1).all()
    if not rows and not gone:
        raise HTTPException(404, "Nothing left to undo for this batch.")
    em = _record_who(db, user, (rows or gone)[0].employee_email)
    _lock_time_sheet(db, em)
    days = sorted({r.local_date for r in rows} | {r.local_date for r in gone})
    # Release review, Oct 27 2026: a day changed after this batch (another
    # batch replaced its punches, or new punches were added there) is never
    # undone underneath that change - restoring the punches this batch
    # replaced would double the day. Refused as a whole.
    own = db.query(TimePunch).filter(TimePunch.batch_id == batch_id).all()
    batch = db.query(TimeEntryBatch).filter(TimeEntryBatch.id == batch_id).first()
    written_at = min((p.created_at or "" for p in own), default="") or (batch.created_at if batch else "")
    changed = {p.local_date for p in own if p.voided and (p.replaced_by_batch or "")}
    if written_at:
        later = (db.query(TimePunch.local_date)
                 .filter(TimePunch.employee_email == em, TimePunch.local_date.in_(days), TimePunch.voided == 0,
                         TimePunch.batch_id != batch_id, TimePunch.created_at >= written_at).all())
        changed |= {d for (d,) in later}
    if changed:
        raise HTTPException(409, "This batch can't be undone: "
                                 f"{', '.join(_us_day(d) for d in sorted(changed))} changed after it (another "
                                 "batch or new punches). Undo that change first, or fix the day by hand.")
    import timesheet_review
    for ds in days:
        _guard_not_finalized(db, em, ds)
        timesheet_review.guard_edit(db, em, ds, user["email"], what="undid time added from a record")
    now = _now_iso()
    _sick = {ds[:4]: (ds, _open_sick(db, em, ds)) for ds in days}
    for r in rows:
        r.voided = 1
        r.adjusted_by = user["email"]
        r.adjusted_at = now
        r.adjust_note = "Undo of Add Time From Record"
    for r in gone:
        r.voided = 0
        r.replaced_by_batch = ""
        r.adjusted_by = user["email"]
        r.adjusted_at = now
        r.adjust_note = "Restored by undo of Add Time From Record"
    db.flush()
    for _d, _was in _sick.values():
        _guard_sick_left(db, em, _d, _was)
    if batch:
        batch.undone_by, batch.undone_at = user["email"], now
    dates = ", ".join(_us_day(d) for d in days)
    from notify_rollup import upsert_rollup
    upsert_rollup(db, recipient=em, key=f"tc-record:{batch_id}", title="HR Took Back Time Added From A Record",
                  line=f"HR took back the time added from a record on {dates}.", replace=True,
                  action={"view": "timeclock", "sub": "timecard", "start": days[0]},
                  company=notification_company(db, em))
    _notify_timecard_change(db, employee_email=em, actor_email=user["email"], local_date=days[0],
                            body=f"{_display_name(db, user['email'])} (HR) undid the time added from a record to "
                                 f"{_display_name(db, em)}'s time sheet for {dates}.",
                            ref_id=batch_id)
    db.commit()
    return {"voided": len(rows), "restored": len(gone)}


# ── Shifts Phase 1: scheduled vs. punched (Oct 14 2026) ──────────────────────

@router.get("/schedule/actuals")
def schedule_actuals(start: str, end: str, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """Attendance against the published schedule for a date range - one cell
    per person and day (shift_attendance.actuals: upcoming / in_progress /
    on_time / late / left_early / no_show / excused / exempt, first in, last
    out, worked minutes, the shift's zone) and totals. Scope = what the
    schedule read lets the caller MANAGE (_visible_emails under
    require_schedule_read: direct reports and the teams they schedule for a
    manager, their groups' members for a group scheduler below manager, the
    People grant's scope, everyone for an administrator) plus themself.
    Someone with no schedule access at all (every employee, for My Shifts)
    gets their own cells. No pay figure is in this payload."""
    import shift_attendance
    try:
        d0, d1 = date.fromisoformat(start), date.fromisoformat(end)
    except (TypeError, ValueError):
        raise HTTPException(400, "Dates are YYYY-MM-DD.")
    if d1 < d0:
        raise HTTPException(400, "The end date is before the start date.")
    if (d1 - d0).days + 1 > 92:
        raise HTTPException(400, "Pick a range of 92 days or fewer.")
    me = (user.get("email") or "").lower()
    try:
        reader = require_schedule_read(user, db)   # carries _sched_extra for a group scheduler
    except HTTPException:
        reader = None
    if reader is None:
        emails = {me}
    else:
        scope = _visible_emails(db, reader)
        if scope is None:
            emails = {(e.work_email or "").lower() for e in db.query(NexusEmployee).all() if _is_active_emp(e)}
        else:
            emails = {(e or "").lower() for e in scope}
        emails.add(me)
    out = shift_attendance.actuals(db, sorted(emails), d0.isoformat(), d1.isoformat())
    # Status words only for anyone but themself unless the reader is a
    # manager (hardening pass, Oct 15): a group scheduler below manager or
    # a People viewer sees no clock stamps and no minutes for others.
    return shift_attendance.for_viewer(out, me, can_manage_shifts(user))


# ── Shifts Phase 2: rules before publish (Neil, Oct 14 2026) ──────────────
# The Share dialog reviews what a publish would do BEFORE it does it: every
# change, the people affected, and the warnings (conflicts + schedule
# rules, shift_rules.py) those shifts will carry once shared - plus any
# rule warning the publish puts on one of those people's OTHER shifts (a
# Thursday added into a streak warns on Sunday). When a warned person's
# company has publishReasonRequired on, the publish must carry a reason -
# stored on every 'shared' change-log row (shift_log.py) and in the "last
# shared" record. It is the AFFECTED person's company that decides, not the
# publisher's: the rules are that company's rules for its people, and a
# manager sharing for two companies answers to the one that asks.

def _employee_names(db: Session) -> dict:
    """{work email (lower): display name} for everyone in People."""
    names = {}
    for e in db.query(NexusEmployee.work_email, NexusEmployee.display_name, NexusEmployee.first_name,
                      NexusEmployee.last_name).all():
        if e.work_email:
            names[e.work_email.lower()] = (e.display_name or "").strip() or f"{e.first_name or ''} {e.last_name or ''}".strip()
    return names


def _publish_review(db: Session, user: dict, d0: str, d1: str, group_id: str = "", emails=None, rows=None) -> dict:
    """What a publish of [d0, d1] (narrowed like publish_schedule) would do,
    computed without changing anything: the same rows _unshared_query would
    share (or `rows`, when the publish has already locked them), each as a
    change line; the warnings those shifts will have after the publish
    (pending edits applied, removals gone) and the rule warnings it adds to
    the people's other shifts; and whether a reason is needed."""
    import shift_rules
    from routers.shift_requests import get_settings as _sr_settings
    from auth import company_of_email_map
    presets = {p.id: p for p in db.query(Shift).all()}
    if rows is None:
        rows = _unshared_query(db, user, d0, d1, group_id, emails).all()
    companies = company_of_email_map(db)
    zone_of = _shift_zones(db, [(r.employee_email, r.group_id) for r in rows], companies=companies)
    names = _employee_names(db)
    changes, shared = [], []   # shared = (effective dict, row) of the shifts that will exist afterward
    for r in rows:
        em = (r.employee_email or "").lower()
        eff = _sched_dict(r, presets, effective=True, team_tz=zone_of(em, r.group_id))
        eff["email"] = em
        if r.pending_delete:
            kind, was = "removed", None
        elif _pending(r) and r.published:
            kind, was = "changed", {"start": r.start_hhmm, "end": r.end_hhmm, "label": r.label or ""}
        else:
            kind, was = "added", None
        who = names.get(em, em) if em else "Open shift"
        minor, why = _quiet_minor(kind, r, eff, who)
        changes.append({"email": em, "name": who, "kind": kind,
                        "date": r.work_date, "start": eff["start"], "end": eff["end"], "label": eff["label"] or "",
                        "shiftId": r.id, "was": was, "minor": minor, "why": why})
        if not r.pending_delete and em:
            shared.append((eff, r))
    people = {c["email"] for c in changes if c["email"]}
    warnings = []
    if shared:
        emails_on = sorted({eff["email"] for eff, _ in shared})
        try:
            lo = (datetime.strptime(d0, "%Y-%m-%d").date() - timedelta(days=1)).isoformat()
            hi = (datetime.strptime(d1, "%Y-%m-%d").date() + timedelta(days=1)).isoformat()
        except ValueError:
            lo, hi = d0, d1
        others = {}
        for o in (db.query(ScheduledShift)
                  .filter(func.lower(ScheduledShift.employee_email).in_(emails_on),
                          ScheduledShift.work_date >= lo, ScheduledShift.work_date <= hi).all()):
            if not o.pending_delete:
                others.setdefault((o.employee_email or "").lower(), []).append(_sched_dict(o, presets, effective=True))
        _priv = _TimeoffPrivacy(db, user.get("email"))
        off = {}
        for t in (db.query(TimeOffRequest)
                  .filter(func.lower(TimeOffRequest.employee_email).in_(emails_on),
                          TimeOffRequest.status.in_(["approved", "pending"]),
                          TimeOffRequest.start_date <= d1, TimeOffRequest.end_date >= d0).all()):
            off.setdefault((t.employee_email or "").lower(), []).append(_timeoff_dict(t, _priv))
        emp_rows = {(e.work_email or "").lower(): e for e in
                    db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email).in_(emails_on)).all()}
        holidays = _company_holidays_for_many(db, emp_rows, d0, d1)
        avail = _availability(db, emails_on)
        for eff, r in shared:
            em = eff["email"]
            base = {"email": em, "name": names.get(em, em), "date": eff["date"], "shiftId": r.id}
            for text in _shift_conflicts(eff, others.get(em, []), off.get(em, []), holidays.get(em, {}), avail.get(em)):
                # A pending time-off request, availability or an overlap with
                # another shift is shown and tagged but never demands a reason
                # (hardening pass, Oct 15): `soft`.
                warnings.append({**base, "text": text, "kind": "conflict", "soft": _soft_conflict(text)})
        rule_rows = shift_rules.publish_warnings(db, emails_on, d0, d1, [r.id for _, r in shared], presets=presets)
        # Scoped to the share (Neil, Oct 30 2026): a warning on a shift outside
        # [d0, d1] counts only when that shift is one the team already sees as
        # it is (published, no edit or removal waiting) - the share is what
        # puts the warning on it. An unshared draft or edit on another date is
        # not part of this share; its warning waits for the share that sends it.
        outside = {w["shiftId"] for w in rule_rows if w.get("shiftId") and not (d0 <= (w.get("date") or "") <= d1)}
        settled = {o.id for o in db.query(ScheduledShift).filter(ScheduledShift.id.in_(list(outside))).all()
                   if o.published and not o.pending_delete and not _pending(o)} if outside else set()
        for w in rule_rows:
            if not (d0 <= (w.get("date") or "") <= d1) and w.get("shiftId") not in settled:
                continue
            base = {"email": w["email"], "name": names.get(w["email"], w["email"]), "date": w["date"], "shiftId": w["shiftId"]}
            for text in w["texts"]:
                warnings.append({**base, "text": text, "kind": "rule", "soft": False})
    required = False
    if warnings:
        asks = {}
        for w in warnings:
            if w.get("soft"):
                continue
            cid = companies.get(w["email"], "") or ""
            if cid not in asks:
                asks[cid] = bool(_sr_settings(db, cid).get("publishReasonRequired"))
            if asks[cid]:
                required = True
                break
    return {"changes": changes, "people": len(people), "warnings": warnings, "reasonRequired": required,
            # Save Without Sharing (11/04/2026): allowed as is only when every
            # change is minor; the rest are listed with why they should be shared.
            "quietOk": all(c["minor"] for c in changes),
            "major": [c for c in changes if not c["minor"]]}


# Save Without Sharing (Neil, 11/04/2026): a manager or HR+ may apply an
# update to the team's schedule WITHOUT telling anyone - no bell, no email,
# no confirm-my-schedule ask (the Outlook event still follows) - for MINOR
# updates only: the same person, the same day, the start and the end each
# moved by at most QUIET_MINOR_MIN minutes, or only the label, note, color,
# break, activities or shift type changed. Anything else is MAJOR - a new
# shift, a removed one, a bigger time change, a change in open slots - and
# needs an "are you sure?" that says why it should be shared
# (`confirm_major` on the publish); the server refuses it without one.
QUIET_MINOR_MIN = 30


def _hhmm_to_min(v: str) -> int:
    try:
        h, m = (v or "")[:5].split(":")
        return int(h) * 60 + int(m)
    except (ValueError, AttributeError):
        return 0


def _quiet_minor(kind: str, row, eff: dict, who: str) -> tuple:
    """(minor, why) for one unshared change. `why` says, for a major one,
    in plain words, why the person should be told."""
    day = _us_day(row.work_date)
    if kind == "removed":
        return False, (f"Removes {who}'s shift on {day} - they would still expect to work it." if row.employee_email
                       else f"Removes an open shift on {day} - people may already be counting on it.")
    if kind == "added":
        return False, (f"A new shift for {who} on {day} - they would not know to come in." if row.employee_email
                       else f"A new open shift on {day} - nobody can pick it up unless it is shared.")
    moved = [abs(_hhmm_to_min(eff["start"]) - _hhmm_to_min(row.start_hhmm)),
             abs(_hhmm_to_min(eff["end"]) - _hhmm_to_min(row.end_hhmm))]
    moved = [min(m, 24 * 60 - m) for m in moved]   # 11:45p -> 12:10a is 25 minutes, not a day
    if max(moved) > QUIET_MINOR_MIN:
        part = "start" if moved[0] >= moved[1] else "end"
        return False, (f"Moves the {part} of {who}'s shift on {day} by {max(moved)} minutes - "
                       f"more than {QUIET_MINOR_MIN}, so they need to know.")
    if int(eff.get("openSlots") or 0) != int(getattr(row, "open_slots", 0) or 0):
        return False, f"Changes how many people the open shift on {day} needs - the team should see it."
    return True, ""


def _soft_conflict(text: str) -> bool:
    """Whether a _shift_conflicts sentence is a heads-up rather than a real
    warning: a request still pending, availability, an overlap with another
    shift. Approved time off and a holiday are real."""
    t = text or ""
    return (t.startswith("Overlaps another shift") or t.startswith("Overlaps requested time off")
            or t.startswith("Time off requested") or t.startswith("Marked unavailable")
            or t.startswith("Outside their availability"))


@router.get("/schedule/publish/review")
def publish_review(start: str, end: str, group_id: str = "", emails: List[str] = Query([]),
                   user: dict = Depends(require_schedule_write), db: Session = Depends(get_db)):
    """The Share dialog's preview: what sharing [start, end] (optionally one
    team / some people) would change, who it touches, the warnings those
    shifts will carry, and whether a reason is needed. Changes nothing.
    `emails` repeats (?emails=a&emails=b) or is comma-separated."""
    d0, d1 = _parse_day(start, "start date").isoformat(), _parse_day(end, "end date").isoformat()
    if d1 < d0:
        raise HTTPException(400, "End date is before the start date.")
    if (_parse_day(end, "end date") - _parse_day(start, "start date")).days + 1 > _PUBLISH_MAX_DAYS:
        raise HTTPException(400, f"Share at most {_PUBLISH_MAX_DAYS} days at a time.")
    picked = [e.strip() for chunk in (emails or []) for e in str(chunk).split(",") if e.strip()]
    return _publish_review(db, user, d0, d1, group_id, picked)


@router.get("/schedule/{sched_id}/history")
def scheduled_history(sched_id: str, user: dict = Depends(require_schedule_read), db: Session = Depends(get_db)):
    """Who did what to one placed shift, newest first (shift_log.py): the
    row must be in the caller's scope or their own. Staff never see a draft,
    nor an edit or removal that is still waiting to be shared - their list
    stops at the last share (shift_log.shared_only)."""
    row = db.query(ScheduledShift).filter(ScheduledShift.id == sched_id).first()
    if not row:
        raise HTTPException(404, "Shift not found")
    me = (user.get("email") or "").lower()
    own = bool(row.employee_email) and (row.employee_email or "").lower() == me
    can_write = _can_write_schedule(user, db)
    if not own and not _row_in_scope(row, _visible_emails(db, user), user):
        raise HTTPException(403, "Outside your team")
    if not can_write and not row.published:
        raise HTTPException(404, "Shift not found")
    entries = shift_log.history(db, row.id, _employee_names(db))
    if not can_write:
        entries = shift_log.shared_only(entries)
    return {"shiftId": row.id, "email": (row.employee_email or "").lower(), "date": row.work_date,
            "entries": entries}


# ── Hardening pass (Oct 15 2026): history of a removed shift, recent shares ──

@router.get("/schedule/history")
def removed_shift_history(email: str, date: str, user: dict = Depends(require_schedule_read),
                          db: Session = Depends(get_db)):
    """What an EMPTY cell can still tell: the log entries of shifts that no
    longer exist on that person-day (removed, cleared, moved away), newest
    first - the same scope rules as a shift's own history (own cell or in
    scope; staff see shared history only). `entries` is [] when there is
    nothing, so the grid shows "History" only when there is."""
    em = (email or "").strip().lower()
    day = _parse_day(date, "date").isoformat()
    if not em:
        raise HTTPException(400, "Pick a person.")
    me = (user.get("email") or "").lower()
    can_write = _can_write_schedule(user, db)
    scope = _visible_emails(db, user)
    if em != me and scope is not None and em not in scope:
        raise HTTPException(403, "Outside your team")
    entries = shift_log.removed_history(db, em, day, _employee_names(db))
    if not can_write:
        entries = shift_log.shared_only(entries)
    return {"email": em, "date": day, "entries": entries}


@router.get("/schedule/shares")
def recent_shares(start: str = "", end: str = "", limit: int = 10, user: dict = Depends(require_schedule_write),
                  db: Session = Depends(get_db)):
    """The shares made with warnings, newest first, from the change log's
    'shared' rows grouped by publish: {publishId, by, byName, at, people,
    shifts, warnings, reason, start, end}. `start`/`end` bound WHEN they
    were shared (YYYY-MM-DD, the last 90 days by default); only publishes
    that touched someone in the caller's scope are listed, and only ones
    that carried a warning (or a reason)."""
    d1 = _parse_day(end, "end date") if end else date.today() + timedelta(days=1)
    d0 = _parse_day(start, "start date") if start else d1 - timedelta(days=90)
    if d1 < d0:
        raise HTTPException(400, "The end date is before the start date.")
    scope = _visible_emails(db, user)
    from models import ShiftChangeLog as Log
    rows = (db.query(Log)
            .filter(Log.action == "shared", Log.publish_id != "",
                    Log.at >= d0.isoformat(), Log.at < (d1 + timedelta(days=1)).isoformat())
            .order_by(Log.at.desc()).all())
    names = _employee_names(db)
    out: dict = {}
    for e in rows:
        if scope is not None and e.employee_email and e.employee_email not in scope:
            continue
        rec = out.setdefault(e.publish_id, {"publishId": e.publish_id, "by": e.actor or "", "byName": names.get(e.actor or "", e.actor or ""),
                                            "at": shift_log._utc_marked(e.at), "people": set(), "shifts": 0, "warnings": 0,
                                            "reason": "", "start": e.work_date or "", "end": e.work_date or ""})
        rec["shifts"] += 1
        if e.employee_email:
            rec["people"].add(e.employee_email)
        after = shift_log._loads(e.after_json) or {}
        rec["warnings"] += len(after.get("warnings") or [])
        if e.reason and not rec["reason"]:
            rec["reason"] = e.reason
        if e.work_date:
            rec["start"] = min(rec["start"] or e.work_date, e.work_date)
            rec["end"] = max(rec["end"] or e.work_date, e.work_date)
    shares = [{**r, "people": len(r["people"])} for r in out.values() if r["warnings"] or r["reason"]]
    shares.sort(key=lambda r: r["at"], reverse=True)
    return {"shares": shares[:max(1, min(int(limit or 10), 50))]}


# ── Shifts Phase 3a: the schedule comes to people (Neil, Oct 14 2026) ─────
# Outlook calendar sync (shift_calendar.py), the personal subscribe feed
# (routers/shift_ical.py) and confirm-my-schedule (shift_confirm.py).

class MyShiftPrefsIn(BaseModel):
    shiftCalendar: Optional[bool] = None   # my shared shifts onto my Outlook calendar


def _my_prefs_payload(db: Session, email: str) -> dict:
    import models
    em = (email or "").lower()
    row = db.query(models.NexusPersonPref).filter(models.NexusPersonPref.email == em).first()
    emp = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em).first()
    from routers.shift_requests import settings_for as _sr_settings_for
    cfg = _sr_settings_for(db, em)
    on = True if row is None or row.shift_calendar is None else bool(int(row.shift_calendar))
    return {"shiftCalendar": on,
            # Why the switch may do nothing: the company has it off, or they
            # have no Microsoft 365 mailbox for the event to land in.
            "companyOutlookCalendar": bool(cfg.get("outlookCalendarOn", False)),
            "hasMailbox": bool(emp is not None and (emp.m365_id or "").strip()),
            "showAs": cfg.get("outlookShowAs") or "free"}


@router.get("/my-prefs")
def my_shift_prefs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The signed-in person's own Shifts switches: {shiftCalendar} (plus why
    it may be moot)."""
    return _my_prefs_payload(db, user["email"])


@router.put("/my-prefs")
def save_my_shift_prefs(body: MyShiftPrefsIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Opting out takes the person's events off their calendar at the next
    sync; opting back in puts the upcoming ones back."""
    import models
    em = user["email"].lower()
    row = db.query(models.NexusPersonPref).filter(models.NexusPersonPref.email == em).first()
    if row is None:
        row = models.NexusPersonPref(email=em)
        db.add(row)
    if body.shiftCalendar is not None:
        row.shift_calendar = 1 if body.shiftCalendar else 0
        import shift_calendar
        today = (datetime.now(timezone.utc) - timedelta(hours=12)).date().isoformat()
        ids = [sid for (sid,) in db.query(ScheduledShift.id)
               .filter(func.lower(ScheduledShift.employee_email) == em, ScheduledShift.published == 1,
                       ScheduledShift.work_date >= today).all()]
        shift_calendar.enqueue(db, ids)
        if not body.shiftCalendar:
            # Opting out means EVERY Nexus event comes off their calendar, past
            # shifts included (review, Oct 15): rows that carry an event go
            # through the skip path, which removes it; rows with no event yet
            # are not worth a Graph call.
            stamp = shift_calendar._now_iso()
            for e in (db.query(models.ShiftCalendarEvent)
                      .filter(models.ShiftCalendarEvent.employee_email == em).all()):
                if e.event_id:
                    e.state, e.last_error, e.updated_at, e.attempts = "pending", "", stamp, 0
                else:
                    e.state = "skipped"
                    e.last_error = "opted out of the Outlook calendar"
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return _my_prefs_payload(db, em)


@router.get("/calendar-sync/status")
def calendar_sync_status(user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """Administrators: is the Outlook sync running, why not, and the queue
    by state - {enabled, reason, pending, ok, errors, skipped}."""
    import shift_calendar
    return shift_calendar.status(db)


@router.post("/schedule/confirm/{publish_id}")
def confirm_schedule(publish_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The person confirms they have seen a shared schedule. 404 when they
    were never asked for that publish."""
    import models
    import shift_confirm
    row = shift_confirm.confirm(db, publish_id, user["email"])
    if row is None:
        raise HTTPException(404, "No confirmation was asked of you for this schedule.")
    # The ask on the bell is done with - for this publish and any older one
    # of the same days that this confirm covered (shift_confirm.confirm).
    db.flush()   # autoflush is off: the stamps above must be visible to the query
    done = [f"schedule-confirm:{a.publish_id}" for a in
            db.query(models.ShiftPublishConfirm)
            .filter(models.ShiftPublishConfirm.employee_email == user["email"].lower(),
                    models.ShiftPublishConfirm.confirmed_at != "").all()]
    for n in (db.query(NexusNotification)
              .filter(NexusNotification.recipient == user["email"].lower(),
                      NexusNotification.actioned == False,   # noqa: E712 - SQLAlchemy expression
                      NexusNotification.ref_id.in_(done)).all()):
        n.actioned = True
    db.commit()
    return {"ok": True, "publishId": publish_id, "confirmedAt": row.confirmed_at,
            "remaining": len(shift_confirm.my_unconfirmed(db, user["email"]))}


@router.get("/my-schedule/confirmations")
def my_schedule_confirmations(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The signed-in person's publishes still waiting on their Confirm:
    [{publishId, at, by, byName, start, end, changes}]."""
    import shift_confirm
    return {"pending": shift_confirm.my_unconfirmed(db, user["email"])}


@router.get("/schedule/confirmations")
def schedule_confirmations(start: str, end: str, user: dict = Depends(require_schedule_write),
                           db: Session = Depends(get_db)):
    """Who has confirmed the publishes that touched their shifts in
    [start, end] - the caller's team scope only:
    {people: [{email, name, publishes: [{publishId, at, confirmedAt|null, nudgedAt|null}]}]}."""
    import shift_confirm
    d0, d1 = _parse_day(start, "start date").isoformat(), _parse_day(end, "end date").isoformat()
    if d1 < d0:
        raise HTTPException(400, "End date is before the start date.")
    people = shift_confirm.manager_list(db, _visible_emails(db, user), d0, d1)
    return {"people": people, "unconfirmed": sum(p["unconfirmed"] for p in people)}


class NudgeIn(BaseModel):
    publish_id: str
    emails: List[str] = []     # optional: only these people


@router.post("/schedule/nudge")
def nudge_confirmations(body: NudgeIn, bt: BackgroundTasks, user: dict = Depends(require_schedule_write),
                        db: Session = Depends(get_db)):
    """"Please confirm your schedule" - one bell + one email per person asked
    for this publish, once per publish, never to someone who confirmed,
    only within the caller's scope."""
    import shift_confirm
    pid = (body.publish_id or "").strip()
    if not pid:
        raise HTTPException(400, "Which publish?")
    out = shift_confirm.nudge(db, pid, body.emails, user["email"], _visible_emails(db, user), bt)
    if out.get("error"):
        raise HTTPException(404, out["error"])
    return out
