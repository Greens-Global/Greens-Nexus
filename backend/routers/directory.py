"""Contact Directory (Support > Contact Directory, Oct 2026).

Every internal person in the company, with just enough to reach them: name,
title, department, company, office, phones, manager, photo - and whether they
are reachable TODAY (time off, leave, company holiday, clocked in / on break /
clocked out, scheduled shift). Open to every signed-in internal user; the
Support tile used to point at a view that no longer existed, so nobody below
the HR grant could look anyone up.

What this deliberately is NOT: the HR People record. No personal email, home
address, pay, compliance, start date or status history ever leaves here - the
payload is built from an allowlist of contact fields, never from
hr._serialize. Externals and guests are neither listed nor allowed to call it
(a partner must not be able to pull the whole company's phone list).

Reach-me-first (Neil, 10/09): the screen leads with Teams chat / call / video;
the mobile number is shown to everyone but sits under the Teams actions.

Two halves, cached differently:
  * the roster (people, departments, companies) changes on HR edits and the
    M365 sync - cached per company-wall key in cache.contact_directory and
    dropped on any NexusEmployee / HrEntity / HrDepartment commit;
  * availability changes every time someone punches or a request is approved -
    computed on every call from a handful of date-bounded queries (today's
    punches, today's time off, today's leave, today's holidays, today's
    shifts), never per person, so the cost stays flat as the roster grows.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import time

import httpx
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import person_phones
import auth
import cache
import person_zone
from database import get_db
from models import (HrCompanyHoliday, HrDepartment, HrEntity, HrLeaveRequest, NexusEmployee,
                    ScheduledShift, TimeOffRequest, TimePunch)
from auth import get_current_user

router = APIRouter(prefix="/directory", tags=["directory"])

# A person's clock, best effort, for "local time" and for which calendar day
# is "today" for them. A recent punch carries the exact UTC offset the browser
# reported and wins; otherwise the US state, then the country. Unknown = the
# company's home zone.
_DEFAULT_TZ = "America/Los_Angeles"
_COUNTRY_TZ = {
    "US": "America/Los_Angeles", "IN": "Asia/Kolkata", "CA": "America/Toronto", "GB": "Europe/London",
    "MX": "America/Mexico_City", "PH": "Asia/Manila", "AE": "Asia/Dubai", "AU": "Australia/Sydney",
    "DE": "Europe/Berlin", "FR": "Europe/Paris", "SG": "Asia/Singapore", "PK": "Asia/Karachi",
    "BD": "Asia/Dhaka", "NP": "Asia/Kathmandu", "LK": "Asia/Colombo", "JP": "Asia/Tokyo",
    "BR": "America/Sao_Paulo", "CO": "America/Bogota", "AR": "America/Argentina/Buenos_Aires",
    "ZA": "Africa/Johannesburg", "NG": "Africa/Lagos", "KE": "Africa/Nairobi", "EG": "Africa/Cairo",
}
_US_STATE_TZ = {
    "CA": "America/Los_Angeles", "WA": "America/Los_Angeles", "OR": "America/Los_Angeles", "NV": "America/Los_Angeles",
    "AZ": "America/Phoenix", "UT": "America/Denver", "CO": "America/Denver", "NM": "America/Denver",
    "MT": "America/Denver", "WY": "America/Denver", "ID": "America/Boise",
    "TX": "America/Chicago", "IL": "America/Chicago", "MN": "America/Chicago", "WI": "America/Chicago",
    "MO": "America/Chicago", "OK": "America/Chicago", "KS": "America/Chicago", "NE": "America/Chicago",
    "IA": "America/Chicago", "AR": "America/Chicago", "LA": "America/Chicago", "MS": "America/Chicago",
    "AL": "America/Chicago", "TN": "America/Chicago", "SD": "America/Chicago", "ND": "America/Chicago",
    "NY": "America/New_York", "NJ": "America/New_York", "FL": "America/New_York", "GA": "America/New_York",
    "NC": "America/New_York", "SC": "America/New_York", "VA": "America/New_York", "MD": "America/New_York",
    "PA": "America/New_York", "MA": "America/New_York", "CT": "America/New_York", "OH": "America/New_York",
    "MI": "America/New_York", "IN": "America/New_York", "KY": "America/New_York", "WV": "America/New_York",
    "DE": "America/New_York", "DC": "America/New_York", "VT": "America/New_York", "NH": "America/New_York",
    "ME": "America/New_York", "RI": "America/New_York",
    "HI": "Pacific/Honolulu", "AK": "America/Anchorage",
}
_STATE_NAMES = {   # the M365 sync stores whatever the admin typed - names as well as codes
    "california": "CA", "washington": "WA", "oregon": "OR", "nevada": "NV", "arizona": "AZ", "utah": "UT",
    "colorado": "CO", "new mexico": "NM", "texas": "TX", "illinois": "IL", "new york": "NY", "new jersey": "NJ",
    "florida": "FL", "georgia": "GA", "north carolina": "NC", "virginia": "VA", "pennsylvania": "PA",
    "massachusetts": "MA", "ohio": "OH", "michigan": "MI", "minnesota": "MN", "hawaii": "HI", "alaska": "AK",
}
# How a punch state and a shift read in the UI. The label is the whole story
# on the card; the detail (a time) sits beside it on the profile. Worded as
# on / off shift (Neil, 10/13: "clearly state if the person is active vs. off
# shift"), the Teams status beside it says whether they are online.
_PUNCH_STATE = {"in": "in", "break_end": "in", "break_start": "break", "out": "out"}
_PUNCH_LABEL = {"in": "On Shift", "break": "On Break", "out": "Off Shift"}
_RECENT_PUNCH_DAYS = 30
# Someone whose last punch put them on the clock (in, on break, back from one)
# this many hours ago or less is still on it, whatever day that punch was.
_STILL_ON_HOURS = 16


def _tz_name(emp, punch_offset_min, punch_at: str | None = None) -> str:
    """IANA zone for a person. The punch offset is exact but has no name;
    the map gives a name whose offset agrees with it when one is known.
    The offset is compared AT THE PUNCH'S INSTANT: an October punch in
    California (PDT, 420) read after the November switch to PST must still
    name Los Angeles, not the zone that is UTC-7 today (Phoenix).
    A zone the person set for themselves (My Profile > Date & Time,
    nexus_employees.time_zone, 11/13/2026) wins over every guess."""
    own = person_zone.of(emp)
    if own:
        return own
    state = (emp.state or "").strip()
    code = state.upper() if len(state) == 2 else _STATE_NAMES.get(state.lower(), "")
    country = (emp.country or "").strip().upper()
    guess = (_US_STATE_TZ.get(code) if country in ("US", "") else None) or _COUNTRY_TZ.get(country) or _DEFAULT_TZ
    if punch_offset_min is None:
        return guess
    # JS getTimezoneOffset() is minutes BEHIND UTC (PDT = 420). Prefer the
    # guessed zone when it agrees; otherwise find any mapped zone that does.
    want = -int(punch_offset_min)
    now = _punch_instant(punch_at)
    for name in [guess, *_US_STATE_TZ.values(), *_COUNTRY_TZ.values()]:
        try:
            off = now.astimezone(ZoneInfo(name)).utcoffset()
        except Exception:   # noqa: BLE001 - a zone the host lacks
            continue
        if off is not None and int(off.total_seconds() // 60) == want:
            return name
    return guess


def inferred_zone(db: Session, emp) -> str:
    """What the directory works out for a person who has set no zone of
    their own: state / country and their latest punch's offset, as
    _availability does. My Profile shows it to the person as "Detected"."""
    email = (getattr(emp, "work_email", "") or "").lower()
    pu = None
    if email:
        since = (datetime.now(timezone.utc) - timedelta(days=_RECENT_PUNCH_DAYS)).isoformat()
        pu = (db.query(TimePunch.tz_offset_min, TimePunch.at)
                .filter(TimePunch.at >= since, TimePunch.voided == 0)
                .filter(func.lower(TimePunch.employee_email) == email)
                .order_by(TimePunch.at.desc()).first())
    guess = _Emp({"state": getattr(emp, "state", "") or "", "country": (getattr(emp, "country", "") or "").upper()})
    return _tz_name(guess, pu[0] if pu else None, pu[1] if pu else None)


def picker_zone(emp) -> str:
    """A person's zone for the people pickers (/myhr/directory, cached per
    company wall): the one they set, else the state / country guess - and
    '' when there is nothing to guess from (the punch offset is live data
    and stays out of that cache), so nothing is said about their clock."""
    own = person_zone.of(emp)
    if own:
        return own
    if not ((emp.state or "").strip() or (emp.country or "").strip()):
        return ""
    return _tz_name(_Emp({"state": emp.state or "", "country": (emp.country or "").upper()}), None)


def _punch_instant(at: str | None) -> datetime:
    """The punch's moment as an aware UTC datetime; now when unreadable."""
    try:
        dt = datetime.fromisoformat((at or "").replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return datetime.now(timezone.utc)


def _still_on(at: str | None, now: datetime) -> bool:
    """Was this punch made in the last _STILL_ON_HOURS? An unreadable time
    is not."""
    try:
        dt = datetime.fromisoformat((at or "").replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return False
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return now - dt <= timedelta(hours=_STILL_ON_HOURS)


def _local_now(tz: str) -> datetime:
    try:
        return datetime.now(ZoneInfo(tz))
    except Exception:   # noqa: BLE001
        return datetime.now(ZoneInfo(_DEFAULT_TZ))


def _hhmm_label(hhmm: str) -> str:
    """'17:30' -> '5:30 PM' (US time format, CLAUDE.md)."""
    try:
        h, m = (hhmm or "").split(":")[:2]
        h, m = int(h), int(m)
    except (ValueError, AttributeError):
        return hhmm or ""
    suffix = "AM" if h < 12 else "PM"
    h12 = h % 12 or 12
    return f"{h12}:{m:02d} {suffix}"


def _mmdd(iso: str) -> str:
    try:
        y, m, d = iso.split("-")
        return f"{int(m):02d}/{int(d):02d}/{y}"
    except (ValueError, AttributeError):
        return iso or ""


def _is_lead(dept, email) -> str:
    if not dept:
        return ""
    if email == (dept.lead_email or "").lower():
        return "lead"
    if email == (dept.backup_email or "").lower():
        return "backup"
    return ""


def _roster(db: Session, scope) -> dict:
    """The cacheable half: everyone the caller may see, contact fields only."""
    q = (db.query(NexusEmployee)
           .filter(NexusEmployee.status != "offboarded")
           .filter(NexusEmployee.work_email != "")
           .filter(or_(NexusEmployee.identity_type.is_(None),
                       NexusEmployee.identity_type.notin_(("guest", "external")))))
    if scope is not None:
        if auth.admits_blank(scope):
            # An Administrator: their companies plus the people with no company (shared).
            blank = or_(NexusEmployee.company.is_(None), NexusEmployee.company == "")
            q = q.filter(or_(NexusEmployee.company.in_(list(scope)), blank) if scope else blank)
        else:
            q = q.filter(NexusEmployee.company.in_(list(scope))) if scope else q.filter(NexusEmployee.id == "")
    rows = q.order_by(NexusEmployee.first_name, NexusEmployee.last_name).all()
    entities = {e.id: e for e in db.query(HrEntity).all()}
    depts = db.query(HrDepartment).order_by(HrDepartment.sort_order, HrDepartment.name).all()
    by_company_dept = {((d.company_id or ""), (d.name or "").strip().lower()): d for d in depts}
    by_email = {(e.work_email or "").lower(): e for e in rows}

    from routers.myhr import _person_name

    # The tier mark beside the name (Neil, 11/02/2026) - auth.tier_of, one query.
    tiers = auth.tiers_by_email(db)
    people = []
    for e in rows:
        email = (e.work_email or "").lower()
        dept = by_company_dept.get((e.company or "", (e.department or "").strip().lower()))
        mgr = by_email.get((e.manager_email or "").lower())
        people.append({
            "email": email,
            "name": _person_name(e),
            "firstName": e.first_name or "",
            "lastName": e.last_name or "",
            "jobTitle": e.job_title or "",
            "designation": e.designation or "",
            "department": e.department or "",
            "departmentRole": _is_lead(dept, email),          # lead | backup | ''
            "tier": tiers.get(email, ""),                      # super | admin | manager | ''
            "division": e.division or "",
            "company": e.company or "",
            "companyName": entities[e.company].name if e.company in entities else "",
            "location": e.location or "",
            "city": e.city or "",
            "state": e.state or "",
            "country": (e.country or "").upper(),
            "officePhone": e.office_phone or "",
            "mobile": e.phone or "",
            "otherPhones": person_phones.shared(e.other_phones),   # never an HR Only one
            # A manager outside this roster (another company behind the wall,
            # someone who left, a guest) is not named and not addressed
            # (People review, 12/29/2026).
            "managerEmail": (e.manager_email or "").lower() if mgr else "",
            "managerName": _person_name(mgr) if mgr else "",
            "photoUrl": e.photo_url or "",
            "status": e.status or "active",                    # onboarding | active | inactive
            "employmentType": e.employment_type or "",
            # Their own working hours, "HH:MM" in their zone ('' = not set) -
            # so a colleague can tell it is late for them before reaching out.
            "workStart": e.work_start or "",
            "workEnd": e.work_end or "",
            "_tz": person_zone.of(e),                          # the zone they set; `timeZone` is stamped per call
            "_id": e.id,                                       # for the leave join; stripped before send
            "_m365": e.m365_id or "",                          # for Teams presence; stripped before send
            "_mgr": bool(e.manager_email),                     # a manager is on record (the gaps); stripped before send
        })
    companies = sorted({p["company"] for p in people if p["company"]})
    shown = [d for d in depts if d.company_id in companies or scope is None]

    def listed(addr) -> str:
        """A head's or backup's address, only when they are in this roster."""
        addr = (addr or "").lower()
        return addr if addr in by_email else ""

    return {
        "people": people,
        "departments": [{"id": d.id, "name": d.name, "companyId": d.company_id,
                         "leadEmail": listed(d.lead_email), "backupEmail": listed(d.backup_email)}
                        for d in shown],
        "companies": [{"id": cid, "name": entities[cid].name if cid in entities else cid} for cid in companies],
        # Departments with no head ON RECORD, for the gaps - never sent as is.
        "_noLead": sorted(d.name for d in shown if not (d.lead_email or "")),
    }


def _availability(db: Session, people: list) -> None:
    """Stamp each person with today's state, in THEIR day. One query per
    source, bounded to a three-day window around UTC today (every zone's
    'today' falls inside it), then matched per person in memory."""
    utc_today = datetime.now(timezone.utc).date()
    window = [(utc_today + timedelta(days=d)).isoformat() for d in (-1, 0, 1)]
    emails = [p["email"] for p in people]
    if not emails:
        return
    by_email = {p["email"]: p for p in people}
    by_id = {p["_id"]: p for p in people}

    # Latest punch per person in the last month: its offset is the person's
    # real clock, and today's last punch is their clock state.
    # ONE row a person and only the four fields read below - the database
    # picks the latest (People review, 12/29/2026: every punch of the month
    # used to be loaded in full to keep the last).
    now_utc = datetime.now(timezone.utc)
    since = (now_utc - timedelta(days=_RECENT_PUNCH_DAYS)).isoformat()
    who = func.lower(TimePunch.employee_email)
    ranked = (db.query(who.label("email"), TimePunch.kind, TimePunch.at, TimePunch.local_date, TimePunch.tz_offset_min,
                       func.row_number().over(partition_by=who, order_by=(TimePunch.at.desc(), TimePunch.id.desc()))
                       .label("nth"))
                .filter(TimePunch.at >= since, TimePunch.voided == 0)
                .filter(who.in_(emails)).subquery())
    last_punch = {pu.email: pu for pu in db.query(ranked).filter(ranked.c.nth == 1).all()}

    for p in people:
        pu = last_punch.get(p["email"])
        p["timeZone"] = _tz_name(_Emp(p), pu.tz_offset_min if pu else None,
                                 pu.at if pu else None)
        p["today"] = _local_now(p["timeZone"]).date().isoformat()
        p["availability"] = None

    # Clock state - when the last punch is from the person's today, or they
    # are still on the clock from before midnight (People review, 12/29/2026:
    # the team in India covering US hours read "Off Shift" after their
    # midnight). A clock-out from an earlier day is not today's state.
    for p in people:
        pu = last_punch.get(p["email"])
        if not pu:
            continue
        state = _PUNCH_STATE.get(pu.kind)
        if not state:
            continue
        if (pu.local_date or pu.at[:10]) != p["today"] and not (state != "out" and _still_on(pu.at, now_utc)):
            continue
        at = _in_zone(pu.at, p["timeZone"])
        p["availability"] = {"state": state, "label": _PUNCH_LABEL[state],
                             "detail": f"since {at}" if state != "out" else f"clocked out at {at}"}

    # Scheduled shift today (published only) - fills in when there is no punch yet.
    shifts = (db.query(ScheduledShift)
                .filter(ScheduledShift.work_date.in_(window), ScheduledShift.published == 1)
                .filter(func.lower(ScheduledShift.employee_email).in_(emails)).all())
    for s in shifts:
        if (getattr(s, "weather_status", "") or "") == "cancelled":
            continue   # a day a weather call cancelled (Weather Call, Oct 12)
        p = by_email.get((s.employee_email or "").lower())
        if p and s.work_date == p["today"] and p["availability"] is None:
            p["availability"] = {"state": "scheduled", "label": "Off Shift",
                                 "detail": f"scheduled {_hhmm_label(s.start_hhmm)} - {_hhmm_label(s.end_hhmm)}"}

    # Time off (Time module), approved, covering today. Confidential or not,
    # the directory only ever says "Time Off" - never the type or the note.
    offs = (db.query(TimeOffRequest)
              .filter(TimeOffRequest.status == "approved")
              .filter(TimeOffRequest.start_date <= window[-1], TimeOffRequest.end_date >= window[0])
              .filter(func.lower(TimeOffRequest.employee_email).in_(emails)).all())
    for r in offs:
        p = by_email.get((r.employee_email or "").lower())
        if not p or not (r.start_date <= p["today"] <= r.end_date):
            continue
        if r.start_time and r.end_time and r.start_date == r.end_date:
            av = {"state": "partial", "label": "Out Part of Today",
                  "detail": f"{_hhmm_label(r.start_time)} - {_hhmm_label(r.end_time)}"}
            if p["availability"] is None or p["availability"]["state"] == "scheduled":
                p["availability"] = av
            continue
        back = r.end_date > p["today"]
        p["availability"] = {"state": "off", "label": "Off Today",
                             "detail": f"through {_mmdd(r.end_date)}" if back else ""}

    # Leave (HR module), approved, covering today - keyed by employee id.
    leaves = (db.query(HrLeaveRequest)
                .filter(HrLeaveRequest.status == "approved")
                .filter(HrLeaveRequest.start_date <= window[-1], HrLeaveRequest.end_date >= window[0])
                .filter(HrLeaveRequest.employee_id.in_(list(by_id))).all())
    for r in leaves:
        p = by_id.get(r.employee_id)
        if p and r.start_date <= p["today"] <= r.end_date:
            p["availability"] = {"state": "off", "label": "On Leave",
                                 "detail": f"through {_mmdd(r.end_date)}" if r.end_date > p["today"] else ""}

    # Company holiday today - unless the person is working anyway (a punch or
    # a published shift on the day says so).
    # The ONE holiday rule (holiday_policies, Oct 30 2026): a country-tagged
    # holiday is only for people in that country (their own, else their
    # company's), and several on one day merge strongest first.
    import holiday_policies as hp
    hols = db.query(HrCompanyHoliday).filter(HrCompanyHoliday.date.in_(window)).all()
    hol_rows: dict = {}
    for h in hols:
        hol_rows.setdefault((h.company_id, h.date), []).append(h)
    co_country = hp.company_countries(db, {p["company"] for p in people})
    for p in people:
        rows = hol_rows.get((p["company"], p["today"]))
        hit = hp.merge_day(rows, hp.person_country(_Emp(p), co_country.get(p["company"], ""))) if rows else None
        name = hit["name"] if hit else ""
        if name and (p["availability"] is None or p["availability"]["state"] == "out"):
            p["availability"] = {"state": "holiday", "label": "Company Holiday", "detail": name}

    # Someone who punches the clock but has not today is off shift. People who
    # never punch (salaried, no Time Clock) stay None - nothing is guessed.
    for p in people:
        if p["availability"] is None and p["email"] in last_punch:
            p["availability"] = {"state": "out", "label": "Off Shift", "detail": ""}


class _Emp:
    """Duck-typed view of a roster dict for _tz_name (state / country, and
    the zone the person set for themselves)."""
    __slots__ = ("state", "country", "time_zone")

    def __init__(self, p: dict):
        self.state = p.get("state", "")
        self.country = p.get("country", "")
        self.time_zone = p.get("_tz", "")


def _in_zone(iso: str, tz: str) -> str:
    try:
        dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return _hhmm_label(dt.astimezone(ZoneInfo(tz)).strftime("%H:%M"))
    except Exception:   # noqa: BLE001
        return ""


def _gaps(people: list, no_lead: list) -> dict:
    """What HR has to fill in for the directory to be complete. Emails, not
    counts, so each row links straight into the person's People profile.
    `people` is the roster as cached (it still says whether a manager is on
    record: one outside the roster is not a gap)."""
    def missing(key):
        return sorted(p["email"] for p in people if not p[key])
    return {
        "manager": missing("_mgr"),
        "department": missing("department"),
        "jobTitle": missing("jobTitle"),
        "photo": missing("photoUrl"),
        "officePhone": sorted(p["email"] for p in people if not (p["officePhone"] or p["mobile"] or p["otherPhones"])),
        "departmentLead": list(no_lead),
    }


def _can_see_gaps(user: dict, db: Session) -> bool:
    return (int(user.get("level") or 0) >= auth._LEVELS["administrator"]
            or auth._module_level(user["email"], "hr", db) > 0)


@router.get("")
def contact_directory(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if user.get("external"):
        raise HTTPException(403, "The contact directory is for company staff.")
    scope = auth.company_scope(user, db)
    key = auth.scope_key(scope)
    roster = cache.contact_directory.get_or_load(key, lambda: _roster(db, scope))
    # Availability mutates the dicts; work on copies so the cached roster stays pure.
    people = [dict(p) for p in roster["people"]]
    _availability(db, people)
    for p in people:
        p.pop("_id", None)
        p.pop("_m365", None)
        p.pop("_tz", None)
        p.pop("_mgr", None)
    out = {
        "people": people,
        "departments": roster["departments"],
        "companies": roster["companies"],
        "me": (user.get("email") or "").lower(),
        "generatedAt": datetime.now(timezone.utc).isoformat(),
    }
    if _can_see_gaps(user, db):
        out["gaps"] = _gaps(roster["people"], roster["_noLead"])
    return out


# ── Teams presence ─────────────────────────────────────────────────────────
# The green / red / amber dot Teams itself shows, read app-only from Graph
# (POST /communications/getPresencesByUserId). Needs the Presence.Read.All
# APPLICATION permission with admin consent on the Entra app - see
# docs/Teams-Presence-Setup.md. Until that is granted, Graph answers 403 and
# this endpoint says {"enabled": false}; the directory simply shows no dots.
#
# Polled every 30 s by every open directory, so: one Graph round trip per
# company-wall key per 30 s (cache.teams_presence), never per viewer; a
# refusal is remembered for 5 minutes rather than retried on every poll.
_GRAPH_PRESENCE = "https://graph.microsoft.com/v1.0/communications/getPresencesByUserId"
_PRESENCE_BATCH = 650          # Graph's documented maximum ids per call
_PRESENCE_RETRY_SEC = 300
_presence_disabled_until: dict[str, tuple[float, str]] = {}


def _fetch_presence(token: str, ids: list) -> dict:
    """{graph user id: {availability, activity}} for every id Graph answers for."""
    out = {}
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    for i in range(0, len(ids), _PRESENCE_BATCH):
        r = httpx.post(_GRAPH_PRESENCE, headers=headers, json={"ids": ids[i:i + _PRESENCE_BATCH]}, timeout=20)
        r.raise_for_status()
        for row in r.json().get("value", []):
            v = {"availability": row.get("availability") or "PresenceUnknown", "activity": row.get("activity") or ""}
            # Automatic replies on: Teams paints the purple Out of Office mark
            # whatever the availability says, so the directory does too.
            if (row.get("outOfOfficeSettings") or {}).get("isOutOfOffice"):
                v["outOfOffice"] = True
            out[(row.get("id") or "").lower()] = v
    return out


@router.get("/presence")
def teams_presence(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if user.get("external"):
        raise HTTPException(403, "The contact directory is for company staff.")
    import graph_mail
    scope = auth.company_scope(user, db)
    key = auth.scope_key(scope)
    admin = int(user.get("level") or 0) >= auth._LEVELS["administrator"]

    def disabled(reason: str) -> dict:
        # The reason names a permission and a portal step - for admins only.
        return {"enabled": False, "presence": {}, **({"reason": reason} if admin else {})}

    until, reason = _presence_disabled_until.get(key, (0.0, ""))
    if until > time.monotonic():
        return disabled(reason)
    if not graph_mail.graph_configured():
        return disabled("Microsoft Graph is not configured (AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET).")

    def load():
        roster = cache.contact_directory.get_or_load(key, lambda: _roster(db, scope))
        by_m365 = {p["_m365"].lower(): p["email"] for p in roster["people"] if p.get("_m365")}
        if not by_m365:
            return {"enabled": True, "presence": {}}
        raw = _fetch_presence(graph_mail.access_token(), list(by_m365))
        return {"enabled": True,
                "presence": {by_m365[gid]: v for gid, v in raw.items() if gid in by_m365},
                "fetchedAt": datetime.now(timezone.utc).isoformat()}

    try:
        return cache.teams_presence.get_or_load(key, load)
    except httpx.HTTPStatusError as e:
        code = e.response.status_code
        why = ("The Entra app lacks the Presence.Read.All application permission, or admin consent "
               "has not been granted - see docs/Teams-Presence-Setup.md." if code in (401, 403)
               else f"Microsoft Graph answered {code}.")
        _presence_disabled_until[key] = (time.monotonic() + _PRESENCE_RETRY_SEC, why)
        return disabled(why)
    except Exception as e:   # noqa: BLE001 - presence is decoration; never break the directory
        why = f"Microsoft Graph unreachable: {type(e).__name__}."
        _presence_disabled_until[key] = (time.monotonic() + 60, why)
        return disabled(why)
