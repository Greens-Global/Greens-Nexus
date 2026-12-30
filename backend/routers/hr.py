import asyncio
import json
import ipaddress
import re
import time
import uuid
import httpx
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, BackgroundTasks, Request
from fastapi.responses import JSONResponse
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from pydantic import BaseModel
from typing import Optional
from database import get_db
import department_teams
import people_guard
import person_phones
import person_secrets
import workflows
from notify_company import notification_company
from auth import require_module_grant, require_owner, hr_scope, is_team_scope, get_current_user, hr_team_limited, admits_blank
from routers.stepup import require_stepup
from currency import is_currency
from models import NexusEmployee, PayrollRate, HrRemovedIdentity, PayrollRateHistory
from phone_format import standard as standard_phone
from services import logo_video

# HR data is the most sensitive in the app. Access is grant-driven (Jun 17): a
# supervisor/manager role no longer auto-opens HR - they need an explicit "hr"
# Access Group grant. Reads need viewer; writes editor. Deleting a person is a
# Super Administrator's by TIER, no grant opens it (the Owner grant level was
# retired - Pranshu, 11/12/2026). Administrator+ bypass reads/writes.
require_hr_read   = require_module_grant("hr", "viewer")
require_hr_write  = require_module_grant("hr", "editor")
require_hr_delete = require_owner
# Compensation + bank are salary-sensitive (Section B): only Global Admins (owner)
# bypass; everyone else needs an explicit "hr_comp" Access Group grant.
require_hr_comp_read  = require_module_grant("hr_comp", "viewer", bypass_level="owner")
require_hr_comp_write = require_module_grant("hr_comp", "editor", bypass_level="owner")


def require_comp_read_or_manager(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Pay & Benefits reads: the hr_comp grant as before, OR (Pranshu, 10/07)
    the Manager tier holding People - for their DIRECT reports only, read only
    and without bank details, checked per record (_direct_report_or_404)."""
    from auth import _LEVELS, _module_level
    if hr_team_limited(user) and _module_level(user["email"], "hr", db) >= 1:
        return user
    if user["level"] >= _LEVELS["owner"] or _module_level(user["email"], "hr_comp", db) >= 1:
        return user
    raise HTTPException(status_code=403, detail="You don't have access to this screen")


def _direct_report_or_404(user: dict, emp: Optional[NexusEmployee], db: Optional[Session] = None) -> None:
    """A manager sees pay only for people whose Reports To is them (or whom
    they back up) - not the rest of the chain they see in People. 404, so
    existence doesn't leak."""
    me = (user.get("email") or "").strip().lower()
    if emp is None:
        raise HTTPException(404, "Employee not found")
    if (emp.manager_email or "").strip().lower() == me:
        return
    # Their backup manager has the same rights (Neil, Oct 13).
    import backup_manager
    if db is not None and (emp.work_email or "").strip().lower() in backup_manager.backed_up_by(db, me):
        return
    raise HTTPException(404, "Employee not found")

router = APIRouter(prefix="/hr", tags=["hr"])

_EMPLOYMENT_TYPES = ("full_time", "part_time", "contractor", "intern")
# 'staged' = an external/guest created for testing, not yet released (Neil,
# Aug 25) - set/cleared only by the external-users staging flow, accepted here
# so HR edits to a staged person's profile don't bounce on validation.
_STATUSES         = ("onboarding", "active", "inactive", "offboarded", "staged")
_IDENTITY_TYPES   = ("internal", "guest", "external")


class EmployeeIn(BaseModel):
    first_name:      str
    last_name:       Optional[str] = ""
    work_email:      Optional[str] = ""
    personal_email:  Optional[str] = ""
    phone:           Optional[str] = ""
    job_title:       Optional[str] = ""
    designation:     Optional[str] = ""
    department:      Optional[str] = ""
    employment_type: Optional[str] = "full_time"
    start_date:      Optional[str] = ""
    manager_email:   Optional[str] = ""
    backup_manager_email: Optional[str] = ""
    status:          Optional[str] = "active"
    location:        Optional[str] = ""
    country:         Optional[str] = ""   # ISO 3166 alpha-2 - THIS person's own country, e.g. for signature phone formatting
    office_phone:    Optional[str] = ""   # Microsoft 365 contact info (Oct 7) - see m365_profile_sync.py
    street_address:  Optional[str] = ""
    city:            Optional[str] = ""
    state:           Optional[str] = ""
    postal_code:     Optional[str] = ""
    company:         Optional[str] = ""
    identity_type:   Optional[str] = "internal"
    contractor:      Optional[dict] = None
    personal:        Optional[dict] = None
    compliance:      Optional[dict] = None
    notes:           Optional[str] = ""
    on_schedule:     Optional[bool] = True   # On the Schedule (11/03/2026, shift_roster.py)


class EmployeeUpdate(BaseModel):
    first_name:      Optional[str] = None
    employee_code:   Optional[str] = None   # Overview's Employee Code (unique, checked in apply_profile_update)
    last_name:       Optional[str] = None
    work_email:      Optional[str] = None
    personal_email:  Optional[str] = None
    phone:           Optional[str] = None
    job_title:       Optional[str] = None
    designation:     Optional[str] = None
    department:      Optional[str] = None
    employment_type: Optional[str] = None
    start_date:      Optional[str] = None
    manager_email:   Optional[str] = None
    backup_manager_email: Optional[str] = None
    status:          Optional[str] = None
    location:        Optional[str] = None
    country:         Optional[str] = None
    office_phone:    Optional[str] = None
    other_phones:    Optional[list[dict]] = None   # person_phones.py
    street_address:  Optional[str] = None
    city:            Optional[str] = None
    state:           Optional[str] = None
    postal_code:     Optional[str] = None
    company:         Optional[str] = None
    division:        Optional[str] = None
    identity_type:   Optional[str] = None
    contractor:      Optional[dict] = None
    personal:        Optional[dict] = None
    compliance:      Optional[dict] = None
    notes:           Optional[str] = None
    external_company: Optional[str] = None   # guest / external rows only: the outside company they belong to


def _validate(employment_type: Optional[str], status: Optional[str], identity_type: Optional[str] = None) -> None:
    if employment_type is not None and employment_type not in _EMPLOYMENT_TYPES:
        raise HTTPException(400, f"employment_type must be one of {_EMPLOYMENT_TYPES}")
    if status is not None and status not in _STATUSES:
        raise HTTPException(400, f"status must be one of {_STATUSES}")
    if identity_type is not None and identity_type not in _IDENTITY_TYPES:
        raise HTTPException(400, f"identity_type must be one of {_IDENTITY_TYPES}")


# --- Company scoping (Neil, Aug 25) -----------------------------------------
# hr_scope(user, db) -> None (unrestricted) or a set of HrEntity ids. Every
# People-admin read/write funnels through these three helpers. Out-of-scope
# people answer 404 (not 403) so existence doesn't leak; company=='' (untagged)
# people are visible only to unrestricted admins.

def _in_scope(emp: Optional[NexusEmployee], scope) -> bool:
    if emp is not None and is_team_scope(scope):   # People limited to their own team (Oct 6)
        return (emp.work_email or "").strip().lower() in scope.emails
    if emp is not None and scope is not None and not (emp.company or "") and admits_blank(scope):
        return True    # an Administrator: people with no company are shared (11/02/2026)
    return emp is not None and (scope is None or (emp.company or "") in scope)


def _assert_scope(emp: Optional[NexusEmployee], scope) -> NexusEmployee:
    # Fail CLOSED for scoped admins: a None emp (soft-deleted and hidden by the
    # session filter, or an orphaned id whose employee row is gone) must 404 for
    # a scoped admin, never fall through unchecked. Unrestricted admins (scope
    # is None) keep the caller's own None handling.
    if scope is not None and not _in_scope(emp, scope):
        raise HTTPException(404, "Employee not found")
    return emp


def _scoped(q, scope):
    """Apply a company (or own-team) scope to a NexusEmployee query."""
    if is_team_scope(scope):
        return q.filter(func.lower(NexusEmployee.work_email).in_(sorted(scope.emails)))
    if scope is not None:
        if admits_blank(scope):
            q = q.filter(or_(NexusEmployee.company.in_(scope), NexusEmployee.company.is_(None),
                             NexusEmployee.company == ""))
        else:
            q = q.filter(NexusEmployee.company.in_(scope))
    return q


def _require_unrestricted(user: dict, db: Session) -> None:
    """For whole-tenant operations (M365 sync, company setup) that can't be
    meaningfully limited to a company subset."""
    if hr_scope(user, db) is not None:
        raise HTTPException(403, "Your People access is limited to specific companies - this action needs company-wide access")


def _next_code(db: Session) -> str:
    """GG-001, GG-002, … - next number after the highest existing code.

    Removed people count too (include_deleted): the soft-delete hook in
    database.py hides them, but they can be restored, and a restored person
    must not come back holding a code that was handed to somebody else."""
    best = 0
    for (code,) in (db.query(NexusEmployee.employee_code)
                    .execution_options(include_deleted=True).all()):
        m = re.fullmatch(r"GG-(\d+)", code or "")
        if m:
            best = max(best, int(m.group(1)))
    return f"GG-{best + 1:03d}"


def _iso_later(a: str, b: str) -> bool:
    """Is the ISO time `a` after `b` ('' = never)?"""
    if not a or not b:
        return bool(a)
    try:
        return datetime.fromisoformat(a) > datetime.fromisoformat(b)
    except (TypeError, ValueError):
        return a > b


def _m365_sync_out(e: NexusEmployee, db: Session = None, last_pass: str = None) -> dict:
    """When this person was last in step with Microsoft 365: the later of
    their own time and the last completed pass over everyone (People review,
    12/29/2026 - a pass that moves nothing for a person no longer writes a
    time on them, so their own time alone read as days old). The pass covers
    a linked person who has not left and is still in Nexus. `last_pass` comes
    from a list, `db` reads it once per request; with neither, their own time
    as before."""
    out = {k: (e.m365_sync or {}).get(k, "") for k in ("at", "error")} if isinstance(e.m365_sync, dict) else {}
    covered = (e.m365_id or "").strip() and (e.status or "") != "offboarded" and not (e.deleted_at or "")
    if (last_pass is None and db is None) or not covered:
        return out
    if last_pass is None:
        import m365_profile_sync
        import request_memo
        last_pass = request_memo.get(db, "m365.last_pass", lambda: m365_profile_sync.last_pass_at(db))
    if last_pass and _iso_later(last_pass, out.get("at") or ""):
        out = {"at": last_pass, "error": out.get("error", "")}
    return out


def _serialize(e: NexusEmployee, db: Session = None, tiers: dict = None, countries: dict = None,
               last_pass: str = None) -> dict:
    # The tier mark beside the name (Neil, 11/02/2026): `tiers` is
    # auth.tiers_by_email(db) for a list (one query), `db` reads one person
    # through the role cache; neither given = '' (the field is always there).
    email = (e.work_email or "").lower()
    if tiers is not None:
        tier = tiers.get(email, "")
    elif db is not None and email:
        import auth
        tier = auth.tier_for(email, db)
    else:
        tier = ""
    return {
        "id": e.id,
        "tier":           tier,
        "employeeCode":   e.employee_code,
        "firstName":      e.first_name,
        "lastName":       e.last_name,
        "workEmail":      e.work_email,
        "personalEmail":  e.personal_email,
        "phone":          e.phone,
        "jobTitle":       e.job_title,
        "designation":    e.designation or "",
        "department":     e.department,
        "employmentType": e.employment_type,
        "startDate":      e.start_date,
        "managerEmail":   e.manager_email,
        # '' = the default backup (manager's manager, else the company HR contact)
        "backupManagerEmail": e.backup_manager_email or "",
        "photoUrl":       e.photo_url,
        "status":         e.status,
        "location":       e.location,
        "country":        e.country or "",
        # Their own country, else their company's (`countries` = company_countries
        # for a list) - what India-only fields like the PAN key off.
        "workCountry":    (_country_of(e, countries) if countries is not None
                           else _person_country(db, e) if db is not None
                           else (e.country or "").strip().upper()),
        "officePhone":    e.office_phone or "",
        "otherPhones":    person_phones.of(e),
        "streetAddress":  e.street_address or "",
        "city":           e.city or "",
        "state":          e.state or "",
        "postalCode":     e.postal_code or "",
        "m365Sync":       _m365_sync_out(e, db, last_pass),
        "company":        e.company,
        "division":       e.division or "",
        "identityType":   e.identity_type or "internal",
        "contractor":     e.contractor or {},
        # Never the National ID itself, only its last four (Neil, 12/29/2026);
        # the whole number goes out through /reveal, each time recorded.
        "personal":       person_secrets.personal_out(e.personal),
        "compliance":     e.compliance or {},
        "statusLog":      e.status_log or [],
        "notes":          e.notes,
        "m365Id":         e.m365_id,
        "asanaId":        e.asana_id,
        "createdAt":      e.created_at,
        "updatedAt":      e.updated_at,
        "deletedAt":      e.deleted_at or "",
        "deletedBy":      e.deleted_by or "",
        # Guest / external rows: the outside company (the org chart shows it
        # as the card's company line, Oct 14 2026).
        "externalCompany": getattr(e, "external_company", "") or "",
        # Probation at a glance (Oct 27 2026, hr_probation.py): status, end
        # date, days left, whether it is ending. The list re-reads it with
        # each company's own reminder window; the profile card has the rest.
        "probation":      _probation_summary(e),
        "onSchedule":     getattr(e, "on_schedule", 1) is None or int(getattr(e, "on_schedule", 1) or 0) != 0,
    }


def _probation_summary(e: NexusEmployee) -> dict:
    import hr_probation
    return hr_probation.summary(e)


def _pay_amount(v) -> object:
    """A base amount to compare: 85000, "85000" and "85000.00" are one pay."""
    try:
        return round(float(str(v).replace(",", "").strip()), 2)
    except ValueError:
        return str(v).strip()


@router.get("/paperwork")
def paperwork_of(email: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """One person's hiring paperwork for HR - the line on their Time Sheet
    ("hold their pay until it is signed"). {"line": ""} when it is done, or
    the caller's reach does not include them."""
    import hr_paperwork
    scope = hr_scope(user, db)
    if is_team_scope(scope):
        return {"line": ""}
    emp = _scoped(db.query(NexusEmployee), scope).filter(
        func.lower(NexusEmployee.work_email) == (email or "").strip().lower()).first()
    return {"line": hr_paperwork.hr_line(hr_paperwork.state(db, emp))}


class PaperworkOnFileIn(BaseModel):
    on_file: bool = True


@router.post("/employees/{eid}/paperwork-on-file")
def paperwork_on_file(eid: str, body: PaperworkOnFileIn, user: dict = Depends(require_hr_write),
                      db: Session = Depends(get_db)):
    """HR says a person's hiring paperwork is on file outside Nexus (signed on
    paper before they were added) - they stop reading as Paperwork Missing.
    Who and when is kept; unticking brings the line back."""
    import hr_paperwork
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    comp = {k: v for k, v in (emp.compliance or {}).items() if k != "paperworkOnFile"}
    if body.on_file:
        comp["paperworkOnFile"] = {"by": user["email"].lower(), "at": datetime.now(timezone.utc).isoformat()}
    emp.compliance = comp                   # reassigned, never mutated in place (JSON column)
    emp.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return {"line": hr_paperwork.hr_line(hr_paperwork.state(db, emp)), "onFile": bool(body.on_file)}


@router.get("/employees")
def list_employees(deleted: bool = False, user: dict = Depends(require_hr_read),
                   db: Session = Depends(get_db)):
    """`deleted=true` returns the removed people INSTEAD of the live ones - the
    Deleted filter in the directory. Live listings need no filtering of their
    own: the session hides removed rows globally (database.py)."""
    scope = hr_scope(user, db)
    q = _scoped(db.query(NexusEmployee), scope)
    if deleted:
        q = (q.execution_options(include_deleted=True)
              .filter(NexusEmployee.deleted_at != "", NexusEmployee.deleted_at.isnot(None)))
    rows = q.order_by(NexusEmployee.first_name, NexusEmployee.last_name).all()
    tiers = __import__("auth").tiers_by_email(db)
    # The last Microsoft 365 pass, read once for the whole list (_m365_sync_out).
    import m365_profile_sync
    import request_memo
    last_pass = request_memo.get(db, "m365.last_pass", lambda: m365_profile_sync.last_pass_at(db))
    if is_team_scope(scope):
        out = [_team_view(_serialize(e, tiers=tiers, last_pass=last_pass)) for e in rows]
    else:
        sees_pay = _has_comp(user, db)
        from holiday_policies import company_countries
        countries = company_countries(db, [e.company for e in rows])
        out = [_serialize(e, tiers=tiers, countries=countries, last_pass=last_pass) for e in rows]
        if not sees_pay:
            for o in out:
                o["contractor"] = {k: v for k, v in (o.get("contractor") or {}).items() if k not in _CONTRACTOR_PAY}
    # More Details values (Oct 27 2026), filtered per caller - never HR Only for a manager.
    import hr_custom_fields
    hr_custom_fields.attach_list_values(db, user, rows, out)
    import hr_probation
    pro = hr_probation.summaries(db, rows)
    for o in out:
        o["probation"] = pro.get(o["id"], o.get("probation"))
    # Hiring paperwork not done, in the row's own words (Neil, 12/18/2026: "where
    # is the big red flashing light saying send Anushka everything?") - HR's
    # list only; a manager's team view never carries it (hr_paperwork.py).
    if not is_team_scope(scope) and not deleted:
        import hr_paperwork
        pw = hr_paperwork.state_map(db, rows)
        for o in out:
            o["paperwork"] = hr_paperwork.hr_line(pw.get(o["id"]))
    # Who covers each person when their manager is out (Neil, Oct 13): the
    # effective Backup Manager and where it comes from - 'set' on the profile,
    # 'manager' (the manager's manager) or 'hr' (the company HR contact).
    import backup_manager
    people, hr_contacts = backup_manager.roster(db)
    for o in out:
        o["backupManager"], o["backupManagerSource"] = backup_manager.resolve(
            (o.get("workEmail") or "").strip().lower(), people, hr_contacts)
    # A scheduled exit (Neil, 11/14/2026): {eventId, lastDay} - the profile
    # offers Change Last Day / Cancel Offboarding instead of a second
    # Offboard, and the list says "Leaving MM/DD". One query for everyone.
    from models import HrLifeEvent
    leaving = {}
    for ev in (db.query(HrLifeEvent.id, HrLifeEvent.employee_id, HrLifeEvent.effective_date)
               .filter(HrLifeEvent.kind == "separation", HrLifeEvent.apply_status == "scheduled")
               .order_by(HrLifeEvent.created_at).all()):
        leaving[ev.employee_id] = {"eventId": ev.id, "lastDay": ev.effective_date or ""}
    for o in out:
        o["scheduledExit"] = leaving.get(o.get("id"))
    return out


def _pay_view(out: dict, user: dict, db: Session) -> dict:
    """A serialized person as THIS caller may read it: a contractor's rate,
    currency and billing rate only with the Pay & Benefits grant (_has_comp) -
    the rate is pay, like a salary (People review, 11/11/2026)."""
    if isinstance(out, dict) and isinstance(out.get("contractor"), dict) and not _has_comp(user, db):
        out["contractor"] = {k: v for k, v in out["contractor"].items() if k not in _CONTRACTOR_PAY}
    return out


def _with_backup(db: Session, out: dict) -> dict:
    """The effective Backup Manager on one serialized employee (Oct 13) - the
    People list carries it for everyone; a save returns it too."""
    import backup_manager
    out["backupManager"], out["backupManagerSource"] = backup_manager.backup_of(db, out.get("workEmail") or "")
    return out


_CONTRACTOR_PAY = ("rate", "rate_type", "currency", "billing_rate", "bill_rate")


PAN_RE = re.compile(r"^[A-Z]{5}[0-9]{4}[A-Z]$")


def _norm_contractor(c: dict) -> dict:
    """Contractor invoice settings (Pranshu, Oct 21): the next invoice number
    is a whole number from 1 - anything else is dropped, never stored."""
    c = dict(c or {})
    try:
        n = int(str(c.get("invoice_next_number", "")).strip())
    except ValueError:
        n = 0
    if n >= 1:
        c["invoice_next_number"] = n
    else:
        c.pop("invoice_next_number", None)
    return c


def _norm_compliance(c: dict) -> dict:
    """PAN (India) is stored uppercased and only in its printed form."""
    c = dict(c or {})
    pan = str(c.get("pan") or "").strip().upper()
    if pan and not PAN_RE.match(pan):
        raise HTTPException(400, "PAN must be 5 letters, 4 digits and a letter, e.g. ABCDE1234F")
    if pan:
        c["pan"] = pan
    else:
        c.pop("pan", None)
    return c


GSTIN_RE = re.compile(r"^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$")


def _norm_gstin(v) -> str:
    """A contractor's GSTIN (Pranshu, Oct 21): uppercased, printed form only; '' clears it."""
    g = str(v or "").strip().upper()
    if g and not GSTIN_RE.match(g):
        raise HTTPException(400, "GSTIN must be 15 characters, e.g. 29ABCDE1234F1Z5")
    return g


def _phone_country(db: Session, own: Optional[str], company: Optional[str]) -> str:
    """The country a number typed with no code belongs to (Neil, 12/29/2026,
    phone_format.py): the person's own, else their company's."""
    own, company = (own or "").strip().upper(), (company or "").strip()
    if own or not company:
        return own
    from holiday_policies import company_countries
    return company_countries(db, [company]).get(company, "")


def _standard_emergency(personal: dict, country: str) -> dict:
    """The emergency contact's phone in the one standard form."""
    em = personal.get("emergency")
    if not isinstance(em, dict) or not em.get("phone"):
        return personal
    return {**personal, "emergency": {**em, "phone": standard_phone(em["phone"], country)}}


def _team_view(row: dict) -> dict:
    """An employee as a manager sees them in People (Oct 6): the job and work
    contact details of Overview, but no Compliance records and no contractor
    rate - never pay - and of the personal record only the emergency contact."""
    row["compliance"] = {}
    row["otherPhones"] = person_phones.shared(row.get("otherPhones"))     # never an HR Only number
    row["contractor"] = {k: v for k, v in (row.get("contractor") or {}).items() if k not in _CONTRACTOR_PAY}
    # The National ID / SSN / Aadhaar stays HR-side (People pass, 11/16/2026):
    # the screen masked it, but the JSON carried it whole to every manager.
    # The person's own My HR drops the same key (myhr.py, "masked IDs stay
    # HR-side").
    # And only the emergency contact of the personal record (Neil, 12/29/2026,
    # replacing part of the 10/06/2026 "Overview as is"): a manager needs who
    # to call, not the date of birth, the home address, the personal email,
    # HR's notes or why a status changed.
    emergency = (row.get("personal") or {}).get("emergency")
    row["personal"] = {"emergency": emergency} if emergency else {}
    row["personalEmail"] = ""
    row["notes"] = ""
    row["statusLog"] = [{k: x[k] for k in ("from", "to", "effectiveDate", "by", "at") if k in x}
                        for x in (row.get("statusLog") or []) if isinstance(x, dict)]
    return row


@router.post("/employees")
def create_employee(body: EmployeeIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    if not body.first_name.strip():
        raise HTTPException(400, "first_name is required")
    _validate(body.employment_type, body.status, body.identity_type)
    # A new person starts as Onboarding or Active (People review, 12/29/2026):
    # Left goes through Offboard, Inactive through Change Status, and a staged
    # outside account is made in External Users - none of them here.
    if (body.status or "active") not in ("onboarding", "active"):
        raise HTTPException(400, "A new person starts as Onboarding or Active.")
    scope = hr_scope(user, db)
    if scope is not None and (body.company or "").strip() not in scope:
        raise HTTPException(403, "Pick one of your companies - your People access is limited to specific companies")
    new_email = (body.work_email or "").strip().lower()
    if new_email and (db.query(NexusEmployee.id)
                        .filter(func.lower(NexusEmployee.work_email) == new_email).first()):
        raise HTTPException(409, f"{new_email} is already the work email of another person in People")
    # The same manager checks the profile save makes (People review, 12/29/2026).
    _check_manager_fields(db, {"manager_email": body.manager_email,
                               "backup_manager_email": body.backup_manager_email}, scope, own={new_email})
    # A contractor's rate is pay (Neil, 11/11/2026): the same rule as the
    # profile save - only Pay & Benefits sets it, on a new person too (People
    # pass, 11/16/2026: Add Person let anyone set it, then hid it from them).
    if (any(str((body.contractor or {}).get(k) or "").strip() for k in _CONTRACTOR_PAY)
            and not _has_comp(user, db)):
        raise HTTPException(403, "Only Pay & Benefits sets a contractor's rate.")
    now = datetime.now(timezone.utc).isoformat()
    lives_in = _phone_country(db, body.country, body.company)
    row = NexusEmployee(
        id=str(uuid.uuid4()),
        employee_code=_next_code(db),
        first_name=body.first_name.strip(),
        last_name=(body.last_name or "").strip(),
        work_email=(body.work_email or "").strip().lower(),
        personal_email=(body.personal_email or "").strip().lower(),
        phone=standard_phone(body.phone or "", lives_in),
        job_title=(body.job_title or "").strip(),
        designation=(body.designation or "").strip(),
        department=(body.department or "").strip(),
        employment_type=body.employment_type or "full_time",
        start_date=(body.start_date or "").strip(),
        manager_email=(body.manager_email or "").strip().lower(),
        backup_manager_email=(body.backup_manager_email or "").strip().lower(),
        status=body.status or "active",
        location=(body.location or "").strip(),
        country=(body.country or "").strip().upper(),
        office_phone=standard_phone(body.office_phone or "", lives_in),
        street_address=(body.street_address or "").strip(),
        city=(body.city or "").strip(),
        state=(body.state or "").strip(),
        postal_code=(body.postal_code or "").strip(),
        company=(body.company or "").strip(),
        identity_type=body.identity_type or "internal",
        contractor=_norm_contractor(body.contractor),
        personal=_standard_emergency(person_secrets.personal_in({}, body.personal or {}), lives_in),
        compliance=_norm_compliance(body.compliance),
        notes=body.notes or "",
        on_schedule=0 if body.on_schedule is False else 1,
        created_by=user["email"],
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    # A new hire added with a start date is on probation from it (Oct 27 2026);
    # added without one, it starts when the start date is filled in.
    import hr_probation
    hr_probation.start_for_new_hire(db, row, user["email"], "Added in People")
    # And their onboarding checklist, as from Hiring (Neil, 12/21/2026).
    import hr_checklists
    hr_checklists.start_when_added(db, row, user["email"])
    workflows.emit(db, "employee.hired", subject=row, actor=user["email"], extra={"how": "people"})
    # If this person was previously removed from Nexus, clear the tombstone so a
    # deliberate re-add is honored and future M365 syncs treat them normally.
    _wemail = (body.work_email or "").strip().lower()
    if _wemail:
        db.query(HrRemovedIdentity).filter(HrRemovedIdentity.work_email == _wemail).delete()
    db.commit()
    db.refresh(row)
    if _wemail:
        # Someone removed and added again gets in at their next request, not
        # up to a minute later (People review, 12/29/2026): the sign-in check
        # keeps its answer about an address for 60 seconds.
        import auth
        auth.invalidate_external_cache(_wemail)
    out = _pay_view(_with_backup(db, _serialize(row, db=db)), user, db)
    # Were they a candidate? The screen offers to mark them hired (hiring_in_people).
    import hiring_in_people
    cand = hiring_in_people.candidate_for(db, row, scope)
    if cand is not None and _may_skip(db, user, cand.company):
        out["openCandidate"] = {"id": cand.id, "name": f"{cand.first_name} {cand.last_name or ''}".strip(),
                                "roleTitle": cand.role_title or "", "stage": cand.stage,
                                "stageLabel": _STAGE_WORDS.get(cand.stage, cand.stage.title())}
    return out


def _check_identity_fields(db: Session, row: NexusEmployee, fields: dict, scope) -> None:
    """What a profile save may not do to the fields that identify a person or
    open someone else's reach (People review, 11/11/2026):
    - Employee Code: never blank, never one another person holds (removed
      people count - they can be restored, as in _next_code).
    - Work email: never one another live person holds - walls, HR rights and
      pay all find a person by it, so two rows with one email mix them up.
    - Manager / Backup Manager: a person inside the caller's People access,
      as the Workflows action already requires - naming a manager in another
      company would open this person's record and pay to them."""
    code = fields.get("employee_code")
    if code is not None and code.strip() != (row.employee_code or ""):
        code = code.strip()
        if not code:
            raise HTTPException(400, "Employee Code cannot be empty")
        taken = (db.query(NexusEmployee.id)
                   .filter(NexusEmployee.employee_code == code, NexusEmployee.id != row.id)
                   .execution_options(include_deleted=True).first())
        if taken:
            raise HTTPException(409, f"Employee Code {code} is already used by another person")
    email = fields.get("work_email")
    if email and email.strip().lower() != (row.work_email or "").strip().lower():
        email = email.strip().lower()
        if (db.query(NexusEmployee.id)
              .filter(func.lower(NexusEmployee.work_email) == email, NexusEmployee.id != row.id).first()):
            raise HTTPException(409, f"{email} is already the work email of another person in People")
    _check_manager_fields(db, fields, scope, row=row,
                          own={(row.work_email or "").strip().lower(), (fields.get("work_email") or "").strip().lower()})


def _check_manager_fields(db: Session, fields: dict, scope, *, row: Optional[NexusEmployee] = None,
                          own=()) -> None:
    """A Manager / Backup Manager being set to a new address (clearing it and
    saving it unchanged are never checked):
    - a person in People who is Active or Onboarding, and never the person
      themselves - for every caller, as the Workflows action requires (People
      review, 12/29/2026: a caller with no company limit could save a typo,
      someone who left or the person's own address). Onboarding counts, so a
      manager who has not started yet can be named.
    - inside the caller's People access, for a caller limited to companies."""
    for key in ("manager_email", "backup_manager_email"):
        mgr_email = (fields.get(key) or "").strip().lower()
        if not mgr_email or (row is not None and mgr_email == (getattr(row, key, "") or "").strip().lower()):
            continue
        label = "Manager" if key == "manager_email" else "Backup Manager"
        if mgr_email in own:
            raise HTTPException(400, f"A person cannot be their own {label.lower()}.")
        # A rehire has two rows under one address: the one who works here counts.
        mgr = next((m for m in db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == mgr_email).all()
                    if (m.status or "active") in ("active", "onboarding")), None)
        if mgr is None:
            raise HTTPException(400, f"{label}: {mgr_email} is not an active person in People - pick someone "
                                     "who works here.")
        if scope is not None and not is_team_scope(scope) and not _in_scope(mgr, scope):
            raise HTTPException(403, f"{label}: that person is outside your People access")


def move_access_to_email(db: Session, old: str, new: str, emp_id: str) -> bool:
    """A work email changed: the tier, the Access Groups and the access limits
    are keyed by email, and so is the Manager / Backup Manager on every person
    who reports to them, so they follow the person to the new address in the
    same save (People review, 12/29/2026: only pay moved, so the new address
    had no tier or groups and their reports still named the old one). The
    same three tables an outside user's corrected address carries
    (external_users.update_external_user). A tier already under the new
    address is kept when it is the higher one. True = something may have
    moved: the caller commits, then clears the caches."""
    from models import NexusRole, NexusGroupMember, NexusAccessScope
    import auth
    old, new = (old or "").strip().lower(), (new or "").strip().lower()
    if not old or not new or old == new:
        return False
    # The old address is still someone else's who works here: it stays theirs.
    if (db.query(NexusEmployee.id)
          .filter(func.lower(NexusEmployee.work_email) == old, NexusEmployee.id != emp_id,
                  NexusEmployee.status != "offboarded").first()):
        return False
    held = db.query(NexusRole.email, NexusRole.role, NexusRole.assigned_by, NexusRole.tier_pinned).filter(
        func.lower(NexusRole.email) == old).first()
    there = db.query(NexusRole.email, NexusRole.role).filter(func.lower(NexusRole.email) == new).first()
    if held and not there:
        db.query(NexusRole).filter(NexusRole.email == held.email).update({"email": new}, synchronize_session=False)
    elif held and there:
        if auth._LEVELS.get(held.role, 1) > auth._LEVELS.get(there.role, 1):
            db.query(NexusRole).filter(NexusRole.email == there.email).update(
                {"role": held.role, "assigned_by": held.assigned_by, "tier_pinned": held.tier_pinned},
                synchronize_session=False)
        db.query(NexusRole).filter(NexusRole.email == held.email).delete(synchronize_session=False)
    # A group both addresses are in keeps the new address's row (group + email is the key).
    both = [g for (g,) in db.query(NexusGroupMember.group_id).filter(func.lower(NexusGroupMember.email) == new).all()]
    mine = db.query(NexusGroupMember).filter(func.lower(NexusGroupMember.email) == old)
    if both:
        mine.filter(NexusGroupMember.group_id.in_(both)).delete(synchronize_session=False)
    mine.update({"email": new}, synchronize_session=False)
    db.query(NexusAccessScope).filter(func.lower(NexusAccessScope.email) == old).update(
        {"email": new}, synchronize_session=False)
    # Row by row, so each report's change is in the change log like any other.
    now = datetime.now(timezone.utc).isoformat()
    for p in (db.query(NexusEmployee).execution_options(include_deleted=True)
              .filter(NexusEmployee.id != emp_id,
                      or_(func.lower(NexusEmployee.manager_email) == old,
                          func.lower(NexusEmployee.backup_manager_email) == old)).all()):
        if (p.manager_email or "").strip().lower() == old:
            p.manager_email = new
        if (p.backup_manager_email or "").strip().lower() == old:
            p.backup_manager_email = new
        p.updated_at = now
    return True


# The one door in and out of Staged, said the same by the profile save and by
# Change Status (People review, 12/29/2026).
STAGED_LEAVES = "This account is staged for testing - use Release & Send Invite (or Remove it)."
STAGED_ENTERS = "Staged is only for an outside account made for testing in External Users."


def apply_profile_update(db: Session, row: NexusEmployee, fields: dict, user: dict, *, scope,
                         source: str = "") -> dict:
    """The People screen's profile save, shared by PATCH /hr/employees/{eid}
    and the Workflows action Set A Person Detail (11/05/2026).

    `fields` is what the caller sets (the route's `model_dump(exclude_unset)`;
    a None value is skipped). Checks the caller's People `scope`, the company
    re-tag, the allowed values, the offboard-only refusal and the first name;
    normalizes and writes each key; adopts pending pay, follows probation and
    the HR checklist; commits; and writes ONE masked field-level AuditLog row
    (`source`, e.g. "Workflow: New Hire Setup", travels in its details).
    Returns {field: (before, after)} for what really changed. Raises
    HTTPException exactly as the route always has - a caller that is not a
    route converts it."""
    _assert_scope(row, scope)
    # Block the re-tag escape: a scoped admin can neither pull someone into
    # their scope nor push someone out of it via the company field.
    company = fields.get("company")
    if scope is not None and company is not None and company.strip() not in scope:
        raise HTTPException(403, "You can't move someone to a company outside your People access")
    # A person's home company is part of their wall (auth._own_company_scope),
    # so an Administrator below Super Administrator never moves their own or
    # another Administrator's - the same rule as their access limits
    # (access_scopes._guard_walled; CLAUDE.md Tiers: nothing set up with the
    # walls off widens reach once they are armed). People pass, 11/16/2026.
    import auth
    if (company is not None and company.strip() != (row.company or "")
            and auth.bound_by_super_rules(user, db)):
        target = (row.work_email or "").lower()
        if target and target == (user.get("email") or "").lower():
            raise HTTPException(403, "You can't change your own company")
        if target and auth.level_for(target, db) >= auth._LEVELS["administrator"]:
            raise HTTPException(403, "Only a Super Administrator changes an Administrator's company.")
    _validate(fields.get("employment_type"), fields.get("status"), fields.get("identity_type"))
    # Account Type (Neil, 12/29/2026): an Administrator's to change, a Super
    # Administrator's when the person is an Administrator or a Super
    # Administrator, and nobody changes their own. By the caller's LEVEL, as
    # the screen reads it - a caller with none (a workflow run as Nexus) is
    # refused like anyone below Administrator. Add Person may still add a
    # Guest (Neil, 11/03/2026): that is create_employee, not this.
    to_type = fields.get("identity_type")
    if to_type is not None and to_type != (row.identity_type or "internal"):
        if int((user or {}).get("level", 0) or 0) < auth._LEVELS["administrator"]:
            raise HTTPException(403, "Only an Administrator changes Account Type.")
        people_guard.refuse_above(db, user, row, "change the Account Type of")
        addr = ((row.work_email if fields.get("work_email") is None else fields["work_email"]) or "").strip().lower()
        if to_type == "internal" and addr and not _in_company_domain(addr, tuple(_entity_domain_map(db))):
            raise HTTPException(400, "Internal is for a company address - this person's work email is outside "
                                     "the company's domains.")
    # Offboarding goes through Offboard (POST /employees/{eid}/offboard), which
    # requires the termination date and runs the leaver steps (Neil, Teams
    # 11/02/2026) - the generic profile save must not slip past it.
    if fields.get("status") == "offboarded" and (row.status or "") != "offboarded":
        raise HTTPException(400, OFFBOARD_ONLY)
    # A staged account leaves staging through one door, Release & Send Invite
    # in External Users (or Remove), and enters it only when it is made there
    # (People review, 12/29/2026): a save to Active here would release it
    # without ever sending the invitation.
    to_status = fields.get("status")
    if to_status is not None and to_status != (row.status or "") and "staged" in (to_status, row.status or ""):
        if (row.status or "") == "staged":
            raise HTTPException(409, STAGED_LEAVES)
        raise HTTPException(409, STAGED_ENTERS)
    first_name = fields.get("first_name")
    if first_name is not None and not first_name.strip():
        raise HTTPException(400, "first_name cannot be empty")
    _check_identity_fields(db, row, fields, scope)
    # A record block is MERGED, never replaced (People review, 11/11/2026): the
    # screens send only the keys that changed, so a block read when the page
    # opened cannot write back a next invoice number a finalized period moved
    # on, or an emergency contact the person changed in My HR. A key sent as
    # "" clears it (the normalizers drop an empty PAN / invoice number).
    # The National ID is sealed on the way in, and the last four a screen was
    # sent never comes back as a value (Neil, 12/29/2026, person_secrets.py).
    lives_in = ""
    if fields.get("phone") or fields.get("office_phone") or fields.get("other_phones") or fields.get("personal"):
        lives_in = _phone_country(db, fields.get("country") if fields.get("country") is not None else row.country,
                                  company if company is not None else row.company)
    if isinstance(fields.get("personal"), dict):
        fields = {**fields, "personal": _standard_emergency(
            person_secrets.personal_in(row.personal, fields["personal"]), lives_in)}
    for key in ("contractor", "personal", "compliance"):
        if isinstance(fields.get(key), dict):
            fields = {**fields, key: {**(getattr(row, key, None) or {}), **fields[key]}}
    # The emergency contact is merged one level deeper (People pass,
    # 11/16/2026): the record sends only the emergency fields HR changed, so a
    # phone the person updated in My HR meanwhile is kept, not written back.
    em_in = (fields.get("personal") or {}).get("emergency")
    if isinstance(em_in, dict):
        em_held = ((row.personal or {}).get("emergency") or {})
        fields = {**fields, "personal": {**fields["personal"], "emergency": {**em_held, **em_in}}}
    # A contractor's rate is pay (Neil, 11/11/2026: "fix what you think"): only
    # the Pay & Benefits grant reads or changes it - the same rule as an
    # employee's salary. Everyone else's save keeps the stored rate.
    if isinstance(fields.get("contractor"), dict) and not _has_comp(user, db):
        held = row.contractor or {}
        for k in _CONTRACTOR_PAY:
            if str(fields["contractor"].get(k) or "") != str(held.get(k) or ""):
                raise HTTPException(403, "Only Pay & Benefits changes a contractor's rate.")
    changes: dict = {}
    old_start = row.start_date or ""
    is_external = (row.identity_type or "internal") in ("guest", "external")
    for key, value in fields.items():
        if value is None:
            continue
        if key == "external_company" and not is_external:
            continue   # an outside company only means something on a guest / external row
        if key in ("personal_email", "notes") and is_team_scope(scope):
            continue   # a manager's copy has these blank (_team_view): never theirs to write back
        if key in ("work_email", "personal_email", "manager_email", "backup_manager_email"):
            value = value.strip().lower()
        elif key in ("phone", "office_phone"):
            value = standard_phone(value, lives_in)
        elif isinstance(value, str) and key != "notes":
            value = value.strip()
        elif key == "contractor":
            value = _norm_contractor(value)
        elif key == "compliance":
            value = _norm_compliance(value)
        elif key == "other_phones":
            if is_team_scope(scope):      # a manager's screen never had the HR Only ones: they stay
                value = [*value, *(p for p in person_phones.of(row) if p.get("hrOnly"))]
            try:
                value = person_phones.clean(value, lives_in)
            except ValueError as e:
                raise HTTPException(400, str(e))
        before = getattr(row, key, None)
        if before != value:
            changes[key] = (before, value)
        setattr(row, key, value)
    row.updated_at = datetime.now(timezone.utc).isoformat()
    if "status" in changes:
        # A status set by the profile save (or Workflows' Set A Person Detail)
        # is a status change like Change Status's: it goes in the Status
        # History and fires "Person Status Changes" (People review, 11/11/2026).
        old_status, new_status = changes["status"]
        log = list(row.status_log or [])
        log.insert(0, {"from": old_status or "", "to": new_status, "reason": source or "Profile Save",
                       "effectiveDate": "", "by": user["email"].lower(), "at": row.updated_at})
        row.status_log = log
        workflows.emit(db, "employee.status_changed", subject=row, actor=user["email"].lower(),
                       changes={"status": (old_status or "", new_status)},
                       extra={"reason": source or "Profile Save", "effectiveDate": ""})
    moved_access = False
    if "work_email" in changes:
        move_pay_to_email(db, changes["work_email"][0], row.work_email)
        moved_access = move_access_to_email(db, changes["work_email"][0], row.work_email, row.id)
        adopt_pending_pay(db, row, user["email"])
    if "start_date" in changes:   # probation follows the start date (hr_probation.py)
        import hr_probation
        hr_probation.on_profile_change(db, row, user["email"].lower(), old_start)
    if changes:   # work authorization, status, dates: the checklist's automatic steps tick now
        import hr_checklists
        hr_checklists.refresh_person(db, row.id, user["email"].lower())
    if "compliance" in changes:   # a renewed right-to-work date settles its "Right-to-Work Expiry" bells
        import reminders
        db.flush()
        reminders.settle_papers(db, row.id)
    db.commit()
    if moved_access:   # the tier and grants are cached by address
        import leaver_cleanup
        both = [changes["work_email"][0], row.work_email]
        leaver_cleanup.forget(both)
        for em in both:
            auth.invalidate_external_cache(em)
    db.refresh(row)
    # Employee <-> Contractor: their Egnyte folder moves between Employees and
    # Contractors (12/18/2026). Part time <-> full time stays where it is.
    if "employment_type" in changes:
        import egnyte_wiring
        import hr_life_events
        if len({hr_life_events.worker_type_of(t) for t in changes["employment_type"]}) > 1:
            egnyte_wiring.place_folder_later(row.id)
    # Field-level audit (Sep 22, 2026). The request-level audit row only says
    # "Updated an employee profile" - when Amy Bolanos's manager silently became
    # someone else, the log could name who saved her record on which day but not
    # WHAT changed, and the question went to the whole team. Record old -> new
    # per field, with pay/identity values masked so the log itself never leaks.
    if changes:
        try:
            import json as _json
            from models import AuditLog
            # "compliance", not "pan": that substring is in "company". The PAN sits inside that JSON.
            # "contractor" too: its JSON carries the contractor's rate and billing rate.
            _mask = ("ssn", "salary", "pay", "rate", "bank", "tax", "passport", "id_number", "compensation", "account",
                     "compliance", "contractor")
            # Inside a JSON block (personal) the keys are masked one by one
            # (People pass, 11/16/2026): "personal" itself matches no mask word,
            # so its National ID and date of birth went into the log in clear.
            _inner = _mask + ("nationalid", "dob", "birth")

            def _redact(val):
                if isinstance(val, dict):
                    return {ik: ("(hidden)" if any(m in str(ik).lower() for m in _inner) else iv)
                            for ik, iv in val.items()}
                return val
            shown = {k: ("(changed)" if any(m in k.lower() for m in _mask)
                         else [None if v[0] is None else str(_redact(v[0]))[:120],
                               None if v[1] is None else str(_redact(v[1]))[:120]])
                     for k, v in changes.items()}
            details = {"employee": row.work_email, "changes": shown}
            if source:
                details["source"] = str(source)[:200]
            db.add(AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                            user_role=str(user.get("role") or ""), action="Changed employee fields",
                            resource_type="employee", resource_id=row.id,
                            details=_json.dumps(details)[:4000]))
            db.commit()
        except Exception as e:   # the audit row must never fail the save
            db.rollback()
            print(f"[hr] field audit skipped: {e}")
    return changes


def mirror_profile_to_entra(db: Session, row: NexusEmployee, fields, changes: dict, out: dict) -> dict:
    """Nexus is the source of truth for profile edits - mirror them onto the
    linked Entra account automatically (best-effort: a Graph hiccup must never
    fail the save; `out["entra"]` says whether Entra took the change). `fields`
    are the keys the save set, `changes` what really changed. Returns `out`,
    re-serialized when Entra was written. Synchronous Graph calls: an async
    caller runs it in a thread."""
    if row.m365_id and (set(fields) & ENTRA_MAPPED_FIELDS):
        if not _entra_writes_enabled():
            out["entra"] = {"synced": False, "skipped": True, "error": _ENTRA_WRITES_OFF_MSG}
            return out
        try:
            import m365_profile_sync
            token = _graph_token()
            # A row still linked to a shared mailbox or a room (the directory
            # sync only lists those now): a person's name is not written on it.
            try:
                mailbox = m365_profile_sync.not_a_person(m365_profile_sync.fetch_user(token, row.m365_id) or {})
            except Exception:   # noqa: BLE001 - cannot tell: the save goes on as before
                mailbox = False
            if mailbox:
                out["entra"] = {"synced": False, "skipped": True, "error": m365_profile_sync.NOT_A_PERSON}
                return out
            left_out = []
            written = _graph_writeback(token, row, db, left_out)
            manager = _graph_set_manager(token, row) if "manager_email" in fields else None
            # The contact fields go through the two-way sync's push as well: it
            # clears a field HR emptied (the writeback above never blanks one)
            # and records the values as the new merge base, so the next pull
            # does not mistake them for a change made in Microsoft 365.
            contact = [k for k in changes if k in m365_profile_sync.CONTACT_COLUMNS]
            if contact:
                m365_profile_sync.push(token, row, contact, country=_phone_country(db, row.country, row.company))
                db.commit()
            out = _with_backup(db, _serialize(row, db=db))
            out["entra"] = {"synced": True, "written": written, "manager": manager}
            if left_out:
                out["entra"]["leftOut"] = left_out
                out["entra"]["note"] = m365_profile_sync.ADMIN_LOCKED_NOTE
        except Exception as e:
            out["entra"] = {"synced": False, "error": str(e)[:200]}
    return out


@router.patch("/employees/{eid}")
def update_employee(eid: str, body: EmployeeUpdate, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    fields = body.model_dump(exclude_unset=True)
    scope = hr_scope(user, db)
    changes = apply_profile_update(db, row, fields, user, scope=scope)
    out = _with_backup(db, _serialize(row, db=db))
    out = _pay_view(mirror_profile_to_entra(db, row, fields, changes, out), user, db)
    return _team_view(out) if is_team_scope(scope) else out   # a manager gets the copy the list gives them


@router.post("/employees/{eid}/m365-sync")
def sync_employee_m365(eid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Bring one person's Microsoft 365 contact info in step now (Refresh on
    their profile): what changed in Microsoft 365 comes in, what HR changed
    goes out. The 15-minute background pass does the same for everyone."""
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    _assert_scope(row, hr_scope(user, db))
    if not (row.m365_id or "").strip():
        raise HTTPException(400, "This person is not linked to a Microsoft 365 account.")
    import m365_profile_sync
    try:
        result = m365_profile_sync.sync_person(db, row)
    except HTTPException:
        raise
    except Exception as e:
        # 424, not 502, for a Microsoft failure (People review, 12/29/2026):
        # the network in front swaps a 502's body for its own page and the
        # toast read "API error 502" - see push_to_entra.
        raise HTTPException(424, f"Microsoft 365 did not answer: {str(e)[:160]}")
    db.refresh(row)
    out = _pay_view(_serialize(row, db=db), user, db)
    out["m365Result"] = result
    out["m365Result"]["writesEnabled"] = _entra_writes_enabled()
    return out


@router.delete("/employees/{eid}")
def delete_employee(eid: str, user: dict = Depends(require_hr_delete), db: Session = Depends(get_db)):
    """Remove from Nexus - REVERSIBLE.

    This used to DROP the row, which took pay, compliance, personal details and
    the entire status history with it: "remove" and "destroy every record we
    hold about this person" were the same button, and a misclick was
    unrecoverable. The row is now marked instead, disappears from every screen
    (the session hides it globally - database.py), and comes back intact through
    /employees/{eid}/restore.

    Still Nexus-only: NO Graph call, the Microsoft 365 account is untouched.
    """
    row = (db.query(NexusEmployee).execution_options(include_deleted=True)
             .filter(NexusEmployee.id == eid).first())
    if not row:
        return {"ok": True}
    _assert_scope(row, hr_scope(user, db))
    if row.deleted_at:
        return {"ok": True, "alreadyRemoved": True}

    now = datetime.now(timezone.utc).isoformat()
    # Tombstone the identity so the M365 sync won't re-create this person from
    # Entra while they are removed. Restore deletes it again.
    if row.work_email or row.m365_id:
        db.add(HrRemovedIdentity(
            id=str(uuid.uuid4()),
            work_email=(row.work_email or "").lower(),
            m365_id=row.m365_id or "",
            removed_by=user["email"],
            removed_at=now,
        ))
    # Out of their job role and Access Groups, tier back to Employee (Pranshu,
    # 12/24/2026: a removed person was still listed in their role). The audit
    # row keeps what they held; Restore does not give it back by itself.
    import leaver_cleanup
    access = {}
    elsewhere = leaver_cleanup.works_elsewhere(db, row)
    if not elsewhere:
        access = leaver_cleanup.drop_access(db, row, user["email"], reason="Removed from Nexus", via="delete")
    row.deleted_at = now
    row.deleted_by = user["email"]
    row.updated_at = now
    db.commit()
    if access:
        leaver_cleanup.forget([row.work_email])
    # A removed person cannot keep working in Nexus (Neil, 12/29/2026): their
    # open tabs and phones are logged out now, as for someone who becomes Left
    # (apply_status_change), and the sign-in gate asks again at the next
    # request, not a minute later. Not when the address is still someone's on
    # another record. A failure here never undoes the removal - it is said.
    sessions = "none - no work email" if not row.work_email else "kept - the address is on another record" if elsewhere else ""
    if not sessions:
        try:
            import bff_session
            bff_session.revoke_sessions(db, row.work_email)
            sessions = "ended"
        except Exception as e:
            db.rollback()
            print(f"[hr] Nexus session revoke failed for removed {row.id}: {e}")
            sessions = f"not ended ({type(e).__name__})"
    if row.work_email:
        import auth
        auth.invalidate_external_cache(row.work_email)
    return {"ok": True, "access": access, "sessions": sessions}


@router.post("/employees/{eid}/restore")
def restore_employee(eid: str, user: dict = Depends(require_hr_delete), db: Session = Depends(get_db)):
    """Put a removed person back, exactly as they were.

    Except their job role and Access Groups: Remove took those away, and
    access is given on purpose (as for a rehire), never by an undo.

    Clearing the tombstone matters as much as clearing the mark: leaving it
    would let the M365 sync keep treating this person as deliberately removed
    and skip them forever, so they would be back in the directory but silently
    frozen out of every future Entra refresh.
    """
    row = (db.query(NexusEmployee).execution_options(include_deleted=True)
             .filter(NexusEmployee.id == eid).first())
    if not row:
        raise HTTPException(404, "That person no longer exists in Nexus")
    _assert_scope(row, hr_scope(user, db))
    if not row.deleted_at:
        return {"ok": True, **_pay_view(_serialize(row, db=db), user, db)}
    # One live person per work email (People pass, 11/16/2026): a removed
    # person's address looks free, so HR may have added them again - restoring
    # the old row then made two live people share one email, and every lookup
    # by email picked one of them at random. The default query sees live rows
    # only (database.py's soft-delete filter).
    email = (row.work_email or "").strip().lower()
    if email and (db.query(NexusEmployee.id)
                    .filter(func.lower(NexusEmployee.work_email) == email, NexusEmployee.id != row.id).first()):
        raise HTTPException(409, f"{email} already belongs to someone in People. Remove or change that person "
                                 "first, then restore this one.")

    q = db.query(HrRemovedIdentity)
    conds = []
    if row.work_email:
        conds.append(HrRemovedIdentity.work_email == row.work_email.lower())
    if row.m365_id:
        conds.append(HrRemovedIdentity.m365_id == row.m365_id)
    if conds:
        q.filter(or_(*conds)).delete(synchronize_session=False)

    row.deleted_at = ""
    row.deleted_by = ""
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    db.refresh(row)
    if row.work_email:   # let back in at once, not when the sign-in gate's minute runs out
        import auth
        auth.invalidate_external_cache(row.work_email)
    return {"ok": True, **_pay_view(_serialize(row, db=db), user, db)}


# ── Hiring pipeline (Phase 2) ─────────────────────────────────────────────────

from models import HrCandidate, HrStageEvent, HrLeaveRequest, HrLeaveBalance, NexusNotification

_STAGES = ("applied", "screening", "interview", "decision", "offer", "hired", "rejected")
# Moves HR makes by hand (Neil, Oct 8: each stage has its own action). Into
# Interview only by SCHEDULING one (hr_interviews.schedule_interview) - "the
# action should not be moved to interview. It should be schedule an interview"
# - which is also how an Offer goes back for another round. The signed hiring
# packet hires by itself; Hired by hand is the exception (see 12/15/2026 below).
# Neil, Oct 14: "you should be able to go backwards to different stages" -
# any earlier stage, by hand or by dragging the card. Hired is final.
# Neil, Oct 19: "it should be interview over and then you take a decision" -
# Decision sits between Interview and Offer (hiring_decision.py); the offer
# itself starts from the offer flow (hr_life_events.start_offer).
# Neil, 12/15/2026: "certain people interview in different ways ... I need
# freedom so I can close this off and say that she's hired" - Mark Hired By
# Hand from ANY open stage, still with the reason (Pranshu: any open stage).
_STAGE_MOVES = {
    "applied":   {"screening", "rejected", "hired"},
    "screening": {"applied", "rejected", "hired"},
    "interview": {"decision", "screening", "applied", "rejected", "hired"},
    "decision":  {"offer", "interview", "screening", "applied", "rejected", "hired"},
    "offer":     {"hired", "decision", "interview", "screening", "applied", "rejected"},
    "rejected":  {"applied", "screening"},     # reopen
    "hired":     set(),
}
# A rejected candidate leaves the board after this long (Neil, Oct 14).
INACTIVE_AFTER_DAYS = 90
_STAGE_HINTS = {
    "interview": "Schedule the interview - that moves them to Interview.",
}
# A candidate's details are editable up to Offer (Neil, 12/08/2026: "edit and
# update at any stage of that process"; Pranshu: until the offer goes out).
# From Offer on only the email changes - the offer letter printed the rest.
OFFER_LOCKED = ("offer", "hired")
# The details a Details Changed line names, in the words the card uses.
_DETAIL_WORDS = {"first_name": "First name", "last_name": "Last name", "phone": "Phone",
                 "role_title": "Role", "department": "Department", "expected_start": "Expected start",
                 "source": "Source", "company": "Company", "email": "Email"}
_LOCKED_DETAILS = ("first_name", "last_name", "phone", "role_title", "department",
                   "expected_start", "source", "company", "role_id", "opening_id")


def _details_changed(db: Session, changed: list) -> str:
    """One line for the timeline: "Role changed from A to B. Phone changed." -
    dates in US format, companies by name, nothing printed that was blank."""
    def word(key, v):
        if not v:
            return ""
        if key == "company":
            from models import HrEntity
            ent = db.query(HrEntity).filter(HrEntity.id == v).first()
            return ent.name if ent else v
        if key == "expected_start":
            from hr_probation import us_date
            return us_date(v)
        return v
    parts = []
    for key, old, new in changed:
        a, b = word(key, old), word(key, new)
        label = _DETAIL_WORDS[key]
        if key in ("phone", "email"):    # contact details are not repeated in the record
            parts.append(f"{label} changed.")
        elif a and b:
            parts.append(f"{label} changed from {a} to {b}.")
        elif b:
            parts.append(f"{label} set to {b}.")
        else:
            parts.append(f"{label} cleared.")
    return " ".join(parts)[:1000]


def _hr_notify(db: Session, recipient: str, title: str, body: str, ref_id: str = "", requested_by: str = "",
               action: Optional[dict] = None, priority: int = 0) -> None:
    """Server-side bell notification (items.py pattern). Empty recipient = noop -
    HR events must always target a person, never broadcast to all managers.
    `action` = {"view": ..., "sub": ...} makes the bell/toast click navigate there.
    `priority=1` puts it in the bar across the top of the recipient's screen
    until they act (Neil, call of 09/29: timecards due, timesheet adjustments)."""
    if not (recipient or "").strip():
        return
    db.add(NexusNotification(
        id=str(uuid.uuid4()), type="custom_alert", recipient=recipient.strip().lower(),
        title=title, body=body, ref_id=ref_id, item_name="", requested_by=requested_by,
        action=json.dumps(action) if action else "", actioned=False, read_by="",
        company=notification_company(db, recipient),
        created_at=datetime.now(timezone.utc).isoformat(), priority=1 if priority else 0,
    ))


class CandidateIn(BaseModel):
    first_name:     str
    last_name:      Optional[str] = ""
    email:          Optional[str] = ""
    phone:          Optional[str] = ""
    expected_interview_on: Optional[str] = ""   # ISO date the interview is expected by
    role_title:     Optional[str] = ""
    department:     Optional[str] = ""
    expected_start: Optional[str] = ""
    source:         Optional[str] = ""
    company:        Optional[str] = ""
    notes:          Optional[str] = ""
    role_id:        Optional[str] = ""     # job role applied for; '' = Other (role_title + department typed)
    opening_id:     Optional[str] = ""     # the job opening they applied for (hiring_openings.py, Oct 27 2026)
    allow_duplicate: Optional[bool] = False  # HR saw "already in Screening for ..." and added them anyway


class CandidateUpdate(BaseModel):
    first_name:     Optional[str] = None
    last_name:      Optional[str] = None
    email:          Optional[str] = None
    phone:          Optional[str] = None
    role_title:     Optional[str] = None
    department:     Optional[str] = None
    expected_start: Optional[str] = None
    source:         Optional[str] = None
    company:        Optional[str] = None
    notes:          Optional[str] = None
    stage:          Optional[str] = None
    stage_note:     Optional[str] = None
    interview_at:   Optional[str] = None   # ISO datetime; '' clears
    role_id:        Optional[str] = None
    expected_interview_on: Optional[str] = None
    inactive:       Optional[bool] = None  # Remove a rejected candidate from the board (True)
    skip_interview: Optional[bool] = None  # with stage="decision": Skip Interview (Neil, Oct 22)
    skip_to:        Optional[bool] = None  # HR++ moves them to any open stage (12/16/2026)
    opening_id:     Optional[str] = None   # the job opening they are linked to; '' unlinks
    # Mark Hired By Hand: "employee" | "contractor" - it decides their Egnyte
    # folder, Employees or Contractors (12/18/2026).
    worker_type:    Optional[str] = None


def _is_inactive(c: HrCandidate) -> bool:
    """Off the board: removed by hand, or rejected 90+ days ago."""
    if (c.inactive_at or "").strip():
        return True
    if c.stage != "rejected":
        return False
    since = (c.rejected_at or c.updated_at or "")[:10]
    cutoff = (datetime.now(timezone.utc) - timedelta(days=INACTIVE_AFTER_DAYS)).strftime("%Y-%m-%d")
    return bool(since) and since < cutoff


# Skip To (Pranshu, 12/16/2026: "HR++ can just skip the step to any step they
# want"): HR for the candidate's company moves them to any of these straight
# away. Offer is still made with Make Offer and Hired with Mark Hired By Hand,
# each with what it needs; Reject keeps its own button.
SKIP_TO_STAGES = ("applied", "screening", "interview", "decision")


def _may_skip(db: Session, user: dict, company: str) -> bool:
    """HR or HR++ (Pranshu, 12/16/2026): the company's HR contact, an
    administrator, or People write access - never the manager tier, which
    reaches Hiring only for its own hires (`hiring_reach`), nor a stand-in.
    The company itself is checked by the route's own scope (_cand_in_scope)."""
    import auth
    import hr_access
    if hr_access.is_hr_for_company(db, user, company or ""):
        return True
    plain = {**user, "hiring_reach": False}
    if auth.hr_team_limited(plain):
        return False
    return user.get("level", 0) >= auth._LEVELS["administrator"] or auth.people_level(plain, db) >= auth._MODULE_LEVEL_RANK["editor"]


def _may_edit_hiring(db: Session, user: dict) -> bool:
    """Whether require_hr_write lets this caller through: the screens hide what
    a People viewer (or an administrator's stand-in) would only be refused."""
    import auth
    return user.get("level", 0) >= auth._LEVELS["administrator"] or auth.people_level(user, db) >= auth._MODULE_LEVEL_RANK["editor"]


def _ser_candidate(c: HrCandidate) -> dict:
    return {
        "expectedInterviewOn": c.expected_interview_on or "", "rejectedAt": c.rejected_at or "",
        "inactive": _is_inactive(c),
        "id": c.id, "firstName": c.first_name, "lastName": c.last_name,
        "email": c.email, "phone": c.phone, "roleTitle": c.role_title,
        "department": c.department, "stage": c.stage,
        "expectedStart": c.expected_start, "source": c.source,
        "company": c.company or "", "roleId": c.role_id or "",
        "interviewAt": c.interview_at or "",
        "decision": c.decision or "", "decisionBy": c.decision_by or "", "decisionAt": c.decision_at or "",
        "interviewSkippedBy": c.interview_skipped_by or "",
        "resumeUrl": c.resume_url, "notes": c.notes, "employeeId": c.employee_id,
        "createdAt": c.created_at, "updatedAt": c.updated_at,
        # The careers page (Oct 27 2026).
        "openingId": getattr(c, "opening_id", "") or "", "location": getattr(c, "location", "") or "",
        "linkedinUrl": getattr(c, "linkedin_url", "") or "", "appliedAt": getattr(c, "applied_at", "") or "",
    }


# Where candidates come from (Neil, Oct 8: "Source should be a drop-down ...
# referral, LinkedIn, Indeed"). A typed "Other - ..." is kept as written.
HIRING_SOURCES = ("Referral", "LinkedIn", "Indeed", "Company Website", "Job Fair",
                  "Recruiter / Agency", "Walk-In", "Careers Page", "Other")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _job_role_for(db: Session, role_id: str, company: str):
    """The job role a candidate applies for - a real role of the hiring company
    (or a shared one). The role decides the title and the department, so they
    can never disagree with what Settings > Access says the role is."""
    from models import NexusGroup
    role = db.query(NexusGroup).filter(NexusGroup.id == role_id, NexusGroup.is_job_role == 1).first()
    if not role:
        raise HTTPException(400, "That role no longer exists - pick another or choose Other.")
    if (role.company_id or "") and (role.company_id or "") != (company or ""):
        raise HTTPException(400, "That role belongs to a different company.")
    return role


def _opening_for(db: Session, opening_id: Optional[str], company: str):
    """The job opening a candidate is linked to - one of the hiring company's,
    still taking candidates. None for ''."""
    oid = (opening_id or "").strip()
    if not oid:
        return None
    from models import HrJobOpening
    op = db.query(HrJobOpening).filter(HrJobOpening.id == oid).first()
    if op is None or (op.company or "") != (company or ""):
        raise HTTPException(400, "That job opening is not one of the hiring company's.")
    if op.status == "closed":
        raise HTTPException(400, "That job opening is closed.")
    return op


def _check_candidate_email(email: str) -> str:
    email = (email or "").strip().lower()
    if email and not _EMAIL_RE.match(email):
        raise HTTPException(400, "That email address doesn't look right.")
    return email


@router.get("/hiring/setup-check")
def hiring_setup_check(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """What hiring needs and does not have yet (Neil, 12/08/2026), inside the
    caller's People reach - hiring_readiness.check. Read only."""
    import hiring_readiness
    return {"items": hiring_readiness.check(db, hr_scope(user, db))}


@router.get("/hiring/options")
def hiring_options(company_id: str = "", all_roles: bool = False,
                   user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """What the Add Candidate form offers for a company: its job roles (and the
    shared ones) with their departments, its departments, and the sources.
    /jobroles is administrator-only; HR picks a role without that grant."""
    from models import NexusGroup
    scope = hr_scope(user, db)
    company_id = (company_id or "").strip()
    if company_id and scope is not None and company_id not in scope:
        raise HTTPException(404, "Company not found")
    q = db.query(NexusGroup).filter(NexusGroup.is_job_role == 1)
    roles = [r for r in q.order_by(NexusGroup.name).all()
             if all_roles or not (r.company_id or "") or (r.company_id or "") == company_id]
    if all_roles and scope is not None:        # questionnaire links: every role HR can see
        roles = [r for r in roles if not (r.company_id or "") or r.company_id in scope]
    depts, leads, entity = [], {}, None
    if company_id:
        entity = db.query(HrEntity).filter(HrEntity.id == company_id).first()
        if entity:
            _ensure_departments(db, entity)
            rows = (db.query(HrDepartment).filter(HrDepartment.company_id == company_id)
                    .order_by(HrDepartment.sort_order, HrDepartment.name).all())
            depts = [d.name for d in rows]
            # The interviewer picker puts the department's lead first (Neil, Oct 19).
            leads = {d.name: [e.lower() for e in (d.lead_email, d.backup_email) if e] for d in rows}
    for r in roles:          # a role's department is always offered, even if the list lacks it
        if r.department and r.department not in depts:
            depts.append(r.department)
    names = {e.id: e.name for e in db.query(HrEntity).all()} if all_roles else {}
    by_key = {_dept_key(k): v for k, v in leads.items()}   # "accounting " still finds Accounting's head
    # The company's job openings that still take candidates (Oct 27 2026).
    from models import HrJobOpening
    openings = ([{"id": o.id, "title": o.title or "", "status": o.status, "roleId": o.role_id or "",
                  "department": o.department or ""}
                 for o in db.query(HrJobOpening).filter(HrJobOpening.company == company_id,
                                                        HrJobOpening.status.in_(("draft", "open", "paused")))
                 .order_by(HrJobOpening.title).all()] if company_id else [])
    return {"openings": openings,
            # Their pay is in this company's own currency (Neil, 12/23/2026).
            "country": ((entity.country if entity else "") or "").strip().upper()[:2],
            "roles": [{"id": r.id, "name": r.name, "department": r.department or "",
                       "companyId": r.company_id or "", "companyName": names.get(r.company_id or "", ""),
                       # No default manager on the role: its department's head (Neil, Oct 22 -
                       # "supervisor should be the department head").
                       "defaultManagerEmail": ((r.default_manager_email or "").lower()
                                               or next(iter(by_key.get(_dept_key(r.department)) or []), "")),
                       # What goes after the offer letter (Neil, 11/03/2026): the role's file, else its duties.
                       "jdFile": ((r.jd_file or {}).get("name") or "") if (r.jd_file or {}).get("path") else "",
                       # Or a Documents template, live (11/04/2026).
                       "jdTemplateId": r.jd_template_id or "",
                       # What goes with the offer letter, in order (11/04/2026) - its names for the offer form.
                       "offerDocs": _offer_docs_of(db, r),
                       # False when the role took the job description off its offer (12/06/2026).
                       "jdInOffer": _offer_has_jd(r),
                       "hasDuties": bool((r.job_description or r.description or "").strip())}
                      for r in roles],
            "departments": depts, "departmentLeads": leads, "sources": list(HIRING_SOURCES),
            "addresses": _interview_addresses(db, company_id),
            "locations": _work_locations(db, company_id),
            # Interview scoring, the Leaderboard and Final Round show only while AI is on (11/14/2026).
            "aiEnabled": _hiring_ai_on()}


def _work_locations(db: Session, company_id: str) -> list:
    """Where a new hire can be placed, for Make Offer's Work Location (Neil,
    12/09/2026: "the location options should be remote, all of our offices,
    and then multiple"): the locations the company picked from the library,
    by name - or the whole library while the company has picked none."""
    if not company_id:
        return []
    mine = (db.query(HrWorkSite).join(HrCompanyWorkSite, HrCompanyWorkSite.site_id == HrWorkSite.id)
            .filter(HrCompanyWorkSite.company_id == company_id).order_by(HrWorkSite.name).all())
    rows = mine or db.query(HrWorkSite).order_by(HrWorkSite.name).all()
    return [{"id": s.id, "name": s.name or "", "address": " ".join((s.address or "").split())}
            for s in rows if (s.name or "").strip()]


def _interview_addresses(db: Session, company_id: str) -> list:
    """Where an in-person interview can be (12/08/2026: "we should have an
    option of select address"): the company's own address, then its work
    sites. HR may still type another."""
    if not company_id:
        return []
    out, seen = [], set()
    ent = db.query(HrEntity).filter(HrEntity.id == company_id).first()
    sites = (db.query(HrWorkSite).join(HrCompanyWorkSite, HrCompanyWorkSite.site_id == HrWorkSite.id)
             .filter(HrCompanyWorkSite.company_id == company_id).order_by(HrWorkSite.name).all())
    pairs = ([(ent.name, ent.physical_address or ent.registered_address)] if ent else []) \
        + [(s.name, s.address) for s in sites]
    for label, addr in pairs:
        addr = " ".join((addr or "").split())
        if addr and addr.lower() not in seen:
            seen.add(addr.lower())
            out.append({"label": label or "", "address": addr})
    return out


def _hiring_ai_on() -> bool:
    from routers.hr_interviews import ai_on
    return ai_on()


def _offer_docs_of(db: Session, role) -> list:
    """[{kind, templateId, name}] the role sends with its offer, in order (11/04/2026)."""
    from routers.jobroles import _ser_offer_docs
    return _ser_offer_docs(db, getattr(role, "offer_docs", None) or [])


def _offer_has_jd(role) -> bool:
    import hr_packet_docs as hpd
    return hpd.offer_has_jd({"role_offer_docs": getattr(role, "offer_docs", None) or []})


def _cand_in_scope(c: Optional[HrCandidate], scope) -> HrCandidate:
    if c is not None and scope is not None and (c.company or "") not in scope:
        raise HTTPException(404, "Candidate not found")
    return c


@router.get("/candidates")
def list_candidates(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    scope = hr_scope(user, db)
    q = db.query(HrCandidate)
    if scope is not None:
        q = q.filter(HrCandidate.company.in_(scope))
    rows = q.order_by(HrCandidate.created_at.desc()).all()
    # Best calibrated interview score per candidate (chip on the kanban card)
    from models import HrInterview
    best: dict = {}
    for iv in db.query(HrInterview).filter(HrInterview.status == "scored").all():
        if (iv.total_score or 0) >= best.get(iv.candidate_id, -1):
            best[iv.candidate_id] = iv.total_score or 0
    # The round that matters on the card: the next one coming up (scheduled or
    # live), else the latest - with who it is with (Neil, Oct 8: the Interview
    # column is "the candidates that are up for interview. Here's date and time").
    ids = [c.id for c in rows]
    rounds: dict = {}
    if ids:
        for iv in (db.query(HrInterview).filter(HrInterview.candidate_id.in_(ids),
                                                HrInterview.status != "canceled")
                   .order_by(HrInterview.at).all()):
            cur = rounds.get(iv.candidate_id)
            cur_upcoming = cur is not None and cur.status in ("scheduled", "live")
            if iv.status in ("scheduled", "live"):
                if not cur_upcoming:          # rows are oldest first: the soonest upcoming wins
                    rounds[iv.candidate_id] = iv
            elif not cur_upcoming:            # no upcoming round: the latest one
                rounds[iv.candidate_id] = iv
    people = {}
    emails = {e for iv in rounds.values() for e in (iv.interviewer_emails or [])}
    if emails:
        people = {r.work_email: (r.display_name or f"{r.first_name} {r.last_name}").strip()
                  for r in db.query(NexusEmployee).filter(NexusEmployee.work_email.in_(emails)).all()}
    # The board card's one next step (11/14/2026): when they entered the stage
    # they are in, where their offer letter stands, and whose decision vote is
    # still owed.
    entered: dict = {}
    offers: dict = {}
    if ids:
        stage_of = {c.id: c.stage for c in rows}
        # The move into the stage, never a line written while there ("Offer letter
        # created"), which made a card that sat for weeks look fresh.
        for ev in (db.query(HrStageEvent.candidate_id, HrStageEvent.from_stage, HrStageEvent.to_stage, HrStageEvent.created_at)
                   .filter(HrStageEvent.candidate_id.in_(ids), or_(HrStageEvent.kind == "", HrStageEvent.kind.is_(None)))
                   .order_by(HrStageEvent.created_at).all()):
            if ev.from_stage != ev.to_stage and ev.to_stage == stage_of.get(ev.candidate_id) and (ev.created_at or "") > entered.get(ev.candidate_id, ""):
                entered[ev.candidate_id] = ev.created_at or ""
        offer_ids = [c.id for c in rows if c.stage == "offer"]
        if offer_ids:
            from hr_life_events import OPEN
            from models import HrLifeEvent
            for cid, status in (db.query(HrLifeEvent.candidate_id, HrLifeEvent.status)
                                .filter(HrLifeEvent.candidate_id.in_(offer_ids), HrLifeEvent.kind == "offer")
                                .order_by(HrLifeEvent.created_at).all()):
                # The latest one says where it stands: expired, declined or voided is not "none set up".
                st = "signed" if status == "completed" else "out" if status in OPEN else status
                if offers.get(cid) != "signed":
                    offers[cid] = st
    out = []
    skip_by_company: dict = {}
    import hiring_decision
    import hiring_in_people
    try:
        owed = hiring_decision.waiting_counts(db, [c for c in rows if c.stage == "decision"])
    except Exception:   # noqa: BLE001 - a card chip never breaks the board
        owed = {}
    in_people = hiring_in_people.people_for(db, rows, scope)
    can_edit = _may_edit_hiring(db, user)
    for c in rows:
        d = _ser_candidate(c)
        d["inPeople"] = hiring_in_people.ser_person(in_people[c.id]) if c.id in in_people else None
        if c.company not in skip_by_company:
            skip_by_company[c.company] = _may_skip(db, user, c.company)
        d["canSkip"], d["canEdit"] = skip_by_company[c.company], can_edit
        d["stageSince"] = entered.get(c.id) or c.created_at or ""
        if c.stage == "offer":
            d["offerState"] = offers.get(c.id, "none")
        if c.stage == "decision":
            d["decisionWaiting"] = owed.get(c.id)
        d["interviewScore"] = round(best[c.id]) if c.id in best else None
        iv = rounds.get(c.id)
        d["interview"] = None if not iv else {
            "id": iv.id, "at": iv.at, "status": iv.status, "templateName": iv.template_name or "",
            "interviewers": [people.get(e, e) for e in (iv.interviewer_emails or [])]}
        out.append(d)
    return out


@router.get("/candidates/{cid}/decision")
def candidate_decision(cid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """The Decision step on the card (Neil, Oct 19): each interviewer's Yes /
    No and why, who has not answered, and the department head's final call."""
    cand = _cand_in_scope(db.query(HrCandidate).filter(HrCandidate.id == cid).first(), hr_scope(user, db))
    if cand is None:
        raise HTTPException(404, "Candidate not found")
    import hiring_decision
    return hiring_decision.summary(db, cand)


@router.get("/candidates/{cid}/history")
def candidate_history(cid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """The candidate's ONE timeline (Neil, Oct 14: "consolidate all of that and
    just make it a notes section ... with time and date and person who put it
    in"): every note, every stage move with its note, and every interview
    that finished with its verdict - oldest first, each with who and when."""
    cand = _cand_in_scope(db.query(HrCandidate).filter(HrCandidate.id == cid).first(), hr_scope(user, db))
    if cand is None:
        raise HTTPException(404, "Candidate not found")
    rows = (db.query(HrStageEvent).filter(HrStageEvent.candidate_id == cid)
            .order_by(HrStageEvent.created_at).all())
    out = [{"kind": e.kind or "move", "fromStage": e.from_stage, "toStage": e.to_stage, "note": e.note,
            "byEmail": e.by_email, "createdAt": e.created_at} for e in rows]
    # The single notes box from before the timeline - kept, shown as a note.
    if (cand.notes or "").strip():
        out.append({"kind": "note", "fromStage": "", "toStage": "", "note": cand.notes.strip(),
                    "byEmail": cand.created_by or "", "createdAt": cand.created_at or "", "legacy": True})
    from models import HrInterview
    for iv in (db.query(HrInterview).filter(HrInterview.candidate_id == cid,
                                            HrInterview.status.in_(("completed", "scored"))).all()):
        score = f"Scored {round(iv.total_score)}/100. " if iv.status == "scored" and iv.total_score is not None else ""
        out.append({"kind": "interview", "fromStage": "", "toStage": "interview",
                    "note": (score + (iv.summary or "")).strip() or "Interview finished.",
                    "byEmail": (iv.interviewer_emails or [iv.organizer_email or ""])[0] if (iv.interviewer_emails or iv.organizer_email) else "",
                    "createdAt": iv.completed_at or iv.at or ""})
    names = {}
    emails = {x["byEmail"].lower() for x in out if x["byEmail"]}
    if emails:
        names = {r.work_email: (r.display_name or f"{r.first_name} {r.last_name}").strip()
                 for r in db.query(NexusEmployee).filter(NexusEmployee.work_email.in_(emails)).all()}
    for x in out:
        x["byName"] = names.get((x["byEmail"] or "").lower(), "") or (
            "The candidate" if x["byEmail"] == "candidate" else (x["byEmail"] or "").split("@")[0].replace(".", " ").title())
    out.sort(key=lambda x: x["createdAt"] or "")
    return out


class CandidateNoteIn(BaseModel):
    note: str


@router.post("/candidates/{cid}/notes")
def add_candidate_note(cid: str, body: CandidateNoteIn, user: dict = Depends(require_hr_read),
                       db: Session = Depends(get_db)):
    """A note on the candidate's timeline - anyone who can see the candidate
    can add one (Neil: "whoever is looking at the candidate should be able to
    put their notes in"). Notes are never edited or deleted - the timeline is
    the record."""
    cand = _cand_in_scope(db.query(HrCandidate).filter(HrCandidate.id == cid).first(), hr_scope(user, db))
    if cand is None:
        raise HTTPException(404, "Candidate not found")
    text = re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", "", body.note or "").strip()[:4000]
    if not text:
        raise HTTPException(400, "Write the note first.")
    now = datetime.now(timezone.utc).isoformat()
    db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage, to_stage=cand.stage,
                        note=text, by_email=user["email"], created_at=now, kind="note"))
    cand.updated_at = now
    db.commit()
    return {"ok": True}


_STAGE_WORDS = {"applied": "Applied", "screening": "Screening", "interview": "Interview", "decision": "Decision",
                "offer": "Offer", "hired": "Hired", "rejected": "Rejected"}


def _duplicate_candidate(db: Session, email: str, scope) -> Optional[HrCandidate]:
    """Another candidate still on the board with this email (any case), inside
    the caller's reach - the one Add Candidate warns about."""
    e = (email or "").strip().lower()
    if not e:
        return None
    from sqlalchemy import func
    q = db.query(HrCandidate).filter(func.lower(HrCandidate.email) == e)
    if scope is not None:
        q = q.filter(HrCandidate.company.in_(scope))
    return next((c for c in q.order_by(HrCandidate.created_at.desc()).all() if not _is_inactive(c)), None)


def hiring_bell_action(db: Session, email: str, cand: HrCandidate) -> dict:
    """Where a hiring bell lands for this person (11/14/2026): the candidate's
    own card for anyone who can open Hiring; an interviewer without Hiring
    access goes to their own open task on the candidate (Decide on, Screen),
    else the card all the same."""
    from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, level_for
    from models import Task
    e = (email or "").strip().lower()
    card = {"view": "hr", "sub": f"hr-hiring-{cand.id}"}
    try:
        if level_for(e, db) >= _LEVELS["administrator"] or _module_level(e, "hr", db) >= _MODULE_LEVEL_RANK["viewer"]:
            return card
    except Exception:   # noqa: BLE001 - a bell never fails over where it points
        return card
    for tid in (getattr(cand, "decision_task_id", "") or "", getattr(cand, "screen_task_id", "") or ""):
        if not tid.strip():
            continue
        t = db.query(Task).filter(Task.id == tid).first()
        if t is not None and not t.completed and e in {(x or "").lower() for x in (t.assignee_emails or [])}:
            return {"view": "tasks", "sub": "mine", "taskId": t.id}
    return card


def _check_date(value: str, label: str) -> str:
    v = (value or "").strip()[:10]
    if v:
        try:
            datetime.strptime(v, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(400, f"{label} is not a valid date.")
    return v


@router.post("/candidates")
def create_candidate(body: CandidateIn, background: BackgroundTasks = None, user: dict = Depends(require_hr_write),
                     db: Session = Depends(get_db)):
    if not body.first_name.strip():
        raise HTTPException(400, "first_name is required")
    scope = hr_scope(user, db)
    if scope is not None and (body.company or "").strip() not in scope:
        raise HTTPException(403, "Pick one of your companies - your People access is limited to specific companies")
    # Neil, Oct 14: "last name is mandatory ... e-mail and phone number needs
    # to be mandatory" - the invites and the offer go there.
    for value, label in ((body.last_name, "Last name"), (body.email, "Email"), (body.phone, "Phone")):
        if not (value or "").strip():
            raise HTTPException(400, f"{label} is required.")
    if not body.allow_duplicate:
        # The same person applying twice (11/14/2026): HR is asked first, and
        # adds them anyway on purpose (allow_duplicate) - never refused outright.
        dup = _duplicate_candidate(db, body.email, scope)
        if dup is not None:
            dup_name = f"{dup.first_name} {dup.last_name}".strip()
            where = _STAGE_WORDS.get(dup.stage, dup.stage.title())
            role = f" for {dup.role_title}" if (dup.role_title or "").strip() else ""
            raise HTTPException(409, {"code": "duplicate_candidate",
                                      "message": f"{dup_name} is already in {where}{role} - add anyway?",
                                      "candidateId": dup.id, "name": dup_name, "stage": dup.stage,
                                      "roleTitle": dup.role_title or ""})
    now = datetime.now(timezone.utc).isoformat()
    role_title, department = (body.role_title or "").strip(), (body.department or "").strip()
    role_id = (body.role_id or "").strip()
    opening = _opening_for(db, body.opening_id, (body.company or "").strip())
    if opening is not None and not role_id and not role_title:
        # Applying for an opening: its role (or title) and department.
        role_id, role_title, department = opening.role_id or "", opening.title or "", opening.department or department
    role_created = ""
    if role_id:
        role = _job_role_for(db, role_id, (body.company or "").strip())
        role_title, department = role.name, (role.department or department)
    elif role_title and (body.company or "").strip():
        # "Other" (Neil, Oct 12): the typed role becomes a real job role of the
        # hiring company - no duplicate if one of that name exists - so the
        # candidate, the packets and Settings > Access all point at one thing.
        import hr_life_events
        from models import NexusGroup
        cand_name = f"{body.first_name.strip()} {(body.last_name or '').strip()}".strip()
        before = {g.id for g in db.query(NexusGroup).filter(NexusGroup.is_job_role == 1).all()}
        role = hr_life_events.create_company_role(db, (body.company or "").strip(), role_title, department,
                                                  user["email"], cand_name)
        role_id, role_title, department = role.id, role.name, (role.department or department)
        if role.id not in before:
            role_created = role.name
    row = HrCandidate(
        id=str(uuid.uuid4()), role_id=role_id,
        first_name=body.first_name.strip(), last_name=(body.last_name or "").strip(),
        email=_check_candidate_email(body.email),
        phone=standard_phone(body.phone or "", _phone_country(db, "", body.company)),
        role_title=role_title, department=department,
        expected_start=(body.expected_start or "").strip(), source=(body.source or "").strip(),
        expected_interview_on=_check_date(body.expected_interview_on, "Expected interview date"),
        company=(body.company or "").strip(), opening_id=opening.id if opening is not None else "",
        notes="", created_by=user["email"], created_at=now, updated_at=now,
    )
    db.add(row)
    db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=row.id, from_stage="",
                        to_stage="applied", note="Candidate added", by_email=user["email"], created_at=now))
    if (body.notes or "").strip():
        # What HR wrote on Add Candidate is the timeline's first note (Oct 14).
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=row.id, from_stage="applied", to_stage="applied",
                            note=body.notes.strip()[:4000], by_email=user["email"], created_at=now, kind="note"))
    # Screening (Neil, Oct 14): one task for the department head and up, due
    # the business day before the interview - never in the way of the add.
    import hiring_screening
    task = None
    try:
        sp = db.begin_nested()
        task = hiring_screening.start(db, row, user["email"])
        sp.commit()
    except Exception as e:   # noqa: BLE001 - the candidate is added either way
        sp.rollback()
        print(f"[hiring] screening task not created for {row.id}: {type(e).__name__}: {e}")
    db.commit()
    db.refresh(row)
    if task is not None and background is not None:
        from task_notify import notify_task_event
        background.add_task(notify_task_event, task.id, "assigned", user["email"])
    out = _ser_candidate(row)
    out["canSkip"] = _may_skip(db, user, row.company)
    out["roleCreated"] = role_created     # the new role's name, '' when an existing one was used
    return out


def create_employee_from_candidate(db: Session, cand: HrCandidate, actor: str,
                                   details: Optional[dict] = None, worker_type: str = "") -> NexusEmployee:
    """The ONE place a hired candidate becomes an employee master record
    (status onboarding) and their onboarding checklist starts. Mark Hired in
    the pipeline and a signed hiring packet (hr_life_events.py) both come
    here, so the two paths can never build a different employee.

    `details` (from the hiring packet's offer) wins over what the candidate
    card says: job_title, department, start_date, manager_email,
    employment_type. The caller sets the candidate's stage and commits."""
    d = details or {}
    now = datetime.now(timezone.utc).isoformat()
    # A former employee coming back (same email) lands on their OLD record -
    # one person, one record, the history intact (Pranshu, Oct 8). Someone
    # who is still active with that email is not a hire at all.
    import hr_life_events as hle
    former = hle.rehire_record(db, cand)
    if former is not None and former.status in ("active", "onboarding", "staged"):
        raise HTTPException(409, f"{former.first_name} {former.last_name} ({former.employee_code}) is already in "
                                 f"People as {former.status} with this email - edit their record instead of hiring.")
    # Mark Hired By Hand says Employee or Contractor (12/18/2026); an employee
    # coming back keeps their part time / full time, else full time.
    if worker_type == "contractor":
        d = {**d, "employment_type": "contractor"}
    elif worker_type == "employee" and (d.get("employment_type") or "contractor") == "contractor":
        back = (former.employment_type or "") if former is not None else ""
        d = {**d, "employment_type": back if back not in ("", "contractor") else "full_time"}
    if former is not None:
        emp = former
        log = list(emp.status_log or [])
        log.insert(0, {"from": emp.status, "to": "onboarding", "reason": "Rehired", "effectiveDate": "",
                       "by": actor, "at": now})
        emp.status_log = log
        emp.first_name, emp.last_name = cand.first_name or emp.first_name, cand.last_name or emp.last_name
        emp.personal_email, emp.phone = cand.email or emp.personal_email, cand.phone or emp.phone
        emp.job_title = d.get("job_title") or cand.role_title or emp.job_title
        emp.department = d.get("department") or cand.department or emp.department
        emp.company = (cand.company or "").strip() or emp.company
        emp.start_date = d.get("start_date") or cand.expected_start or emp.start_date
        emp.manager_email = (d.get("manager_email") or "").strip().lower() or emp.manager_email
        emp.backup_manager_email = (d.get("backup_manager_email") or "").strip().lower() or emp.backup_manager_email
        emp.employment_type = d.get("employment_type") or emp.employment_type or "full_time"
        emp.status, emp.updated_at = "onboarding", now
        if emp.m365_id and _entra_writes_enabled():      # leaving renamed the account "Z #Inactive ..."
            threading.Thread(target=_rename_back, daemon=True,
                             args=(emp.m365_id, f"{emp.first_name} {emp.last_name or ''}".strip())).start()
    else:
        # A hiring packet built from Documents may have printed a number
        # already (Oct 14): use it while it is still free.
        code = (d.get("employee_code") or "").strip()
        if not code or db.query(NexusEmployee.id).filter(NexusEmployee.employee_code == code)                 .execution_options(include_deleted=True).first():
            code = _next_code(db)
        emp = NexusEmployee(
            id=str(uuid.uuid4()), employee_code=code,
            first_name=cand.first_name, last_name=cand.last_name,
            personal_email=cand.email, phone=cand.phone,
            job_title=d.get("job_title") or cand.role_title,
            department=d.get("department") or cand.department,
            company=(cand.company or "").strip(),
            start_date=d.get("start_date") or cand.expected_start,
            manager_email=(d.get("manager_email") or "").strip().lower(),
            backup_manager_email=(d.get("backup_manager_email") or "").strip().lower(),
            employment_type=d.get("employment_type") or "full_time",
            status="onboarding",
            created_by=actor, created_at=now, updated_at=now,
        )
        db.add(emp)
    if d.get("work_mode") in _WORK_MODES:       # picked on the offer: theirs alone, on Time & Scheduling
        emp.work_remote = _WORK_MODES[d["work_mode"]]
        _set_allowed_sites(emp, d.get("work_site_ids") or [])
    cand.employee_id = emp.id
    # Their job opening's seat is taken - the last one marks it Filled (Oct 27 2026).
    if (getattr(cand, "opening_id", "") or "").strip():
        try:
            sp = db.begin_nested()
            import hiring_openings
            hiring_openings.seat_filled(db, cand, actor)
            sp.commit()
        except Exception as e:   # noqa: BLE001 - never block the hire
            sp.rollback()
            print(f"[hr] opening seat not counted for {cand.id}: {type(e).__name__}: {e}")
    # Their onboarding checklist starts with the hire (hr_checklists.py).
    import hr_checklists
    # The role they were hired into adds its own steps - passed in, because
    # cand.employee_id is not flushed yet (autoflush is off).
    hr_checklists.start_on_hire(db, emp, actor, role_id=cand.role_id or "")
    # And their probation, from the start date (Oct 27 2026, hr_probation.py).
    import hr_probation
    hr_probation.start_for_new_hire(db, emp, actor, "Hired")
    # Their interview recordings and transcripts come with them onto the
    # profile's Documents (routers/hr_interviews.py).
    try:
        from routers.hr_interviews import attach_interview_files
        attach_interview_files(db, cand)
    except Exception as e:   # noqa: BLE001 - never block the hire
        print(f"[hr] interview files not attached for {emp.id}: {type(e).__name__}: {e}")
    # Their Egnyte folder - <Company>/Human Resources/<Employees or
    # Contractors>/<Name> with its six subfolders - once the hire is saved
    # (Pranshu, 12/09/2026). A hire by hand has no signed offer to file, so
    # when the folder cannot be made HR is told here.
    import egnyte_wiring
    egnyte_wiring.folder_after_hire(db, emp, tell_hr=details is None)
    workflows.emit(db, "employee.hired", subject=emp, actor=actor,
                   extra={"how": "candidate", "candidateId": cand.id})
    # The pipeline sets the stage before coming here; a signed packet leaves it on Offer.
    workflows.emit(db, "candidate.hired", subject=cand, actor=actor,
                   changes={"stage": ("offer" if cand.stage == "hired" else cand.stage, "hired")},
                   extra={"employeeId": emp.id})
    return emp


@router.patch("/candidates/{cid}")
def update_candidate(cid: str, body: CandidateUpdate, background: BackgroundTasks = None,
                     user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    # Locked: a stage move, a reroute and the rounds it cancels must not race another save.
    row = db.query(HrCandidate).filter(HrCandidate.id == cid).with_for_update().first()
    if not row:
        raise HTTPException(404, "Candidate not found")
    scope = hr_scope(user, db)
    _cand_in_scope(row, scope)
    if scope is not None and body.company is not None and body.company.strip() not in scope:
        raise HTTPException(403, "You can't move a candidate to a company outside your People access")
    if row.stage in OFFER_LOCKED and any(
            getattr(body, k) is not None and getattr(body, k).strip() != (getattr(row, k) or "")
            for k in _LOCKED_DETAILS):
        raise HTTPException(409, "Once the offer is out only the email can change. Move them back to "
                                 "Decision to change the rest.")
    now = datetime.now(timezone.utc).isoformat()
    created_employee = None
    decision_task = None

    old_stage = row.stage
    if body.stage is not None and body.stage != row.stage:
        if body.stage not in _STAGES:
            raise HTTPException(400, f"stage must be one of {_STAGES}")
        skip_to = bool(body.skip_to)
        # Skipping and hiring by hand are HR's (Neil, 12/16/2026: "override, override,
        # skip, and she gets added in" - HR++ only).
        if (skip_to or body.stage == "hired") and not _may_skip(db, user, row.company):
            raise HTTPException(403, "Only HR can skip steps or mark someone hired by hand.")
        if skip_to and (row.stage == "hired" or body.stage not in SKIP_TO_STAGES):
            raise HTTPException(409, "Skip To moves them to Applied, Screening, Interview or Decision - "
                                     "make the offer with Make Offer, and mark them hired with Mark Hired By Hand.")
        # Skip Interview (Neil, Oct 22: "it could be the interview has already
        # happened") - straight to Decision from before Interview, on purpose only.
        # Skip To Decision from before Interview is the same thing.
        skip = bool(body.skip_interview) or (skip_to and body.stage == "decision" and row.stage in ("applied", "screening"))
        if skip and not (body.stage == "decision" and row.stage in ("applied", "screening")):
            raise HTTPException(409, "Only a candidate who has not reached Interview can skip it.")
        if not (skip or skip_to) and body.stage not in _STAGE_MOVES.get(row.stage, set()):
            raise HTTPException(409, _STAGE_HINTS.get(body.stage)
                                or f"A candidate in {row.stage} can't move to {body.stage}.")
        if row.stage == "offer" and body.stage != "hired" or body.stage == "rejected":
            # A hiring packet still out would hire them the moment they sign -
            # never under a candidate moved back or rejected.
            import hr_life_events as hle
            if hle.active_hire_event(db, row.id):
                raise HTTPException(409, "Their offer letter or hiring packet is still open - void it first "
                                         "(on its card), then move them.")
        if body.stage == "hired":
            # A signature would hire them a second time.
            import hr_life_events as hle
            if hle.active_hire_event(db, row.id):
                raise HTTPException(409, "Their offer letter or hiring packet is still open - void it first "
                                         "(on its card), then mark them hired.")
            if not (body.stage_note or "").strip():
                raise HTTPException(400, "Say why they are marked hired by hand.")
            if (body.worker_type or "").strip().lower() not in ("employee", "contractor"):
                raise HTTPException(400, "Choose whether they are hired as an Employee or a Contractor - "
                                         "it decides their folder in Egnyte.")
        import hiring_decision
        if body.stage == "decision":
            note = (body.stage_note or "").strip()
            if skip:
                note = "Interview skipped" + (f" - {note}" if note else "")
                row.interview_skipped_by = user["email"]
                import hiring_screening
                hiring_screening.close(db, row)      # nothing left to screen before an interview
            # The "Decide on" task for the interviewers and the department head.
            decision_task = hiring_decision.enter(db, row, user["email"], note)
        else:
            if body.stage in ("applied", "screening", "interview"):
                row.interview_skipped_by = ""        # back before the interview: it is owed again
            db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=row.id, from_stage=row.stage,
                                to_stage=body.stage, note=(body.stage_note or "").strip(),
                                by_email=user["email"], created_at=now))
            row.stage = body.stage
            hiring_decision.close(db, row)           # left Decision - nothing left to decide
            if body.stage in ("applied", "screening") and old_stage not in ("applied", "screening"):
                import hiring_screening
                hiring_screening.reopen(db, row, user["email"])       # owed again, unless someone did it
        if body.stage in ("rejected", "hired"):
            import hiring_screening
            hiring_screening.close(db, row)          # nothing left to screen
            # ...nor to interview: a round still live, or a bell missed, is done too.
            import bell_settle
            from routers.hr_interviews import INTERVIEW_ASK
            bell_settle.settle(db, ref_id=row.id, types=("custom_alert",), title_prefixes=(INTERVIEW_ASK,))
        if body.stage == "rejected":
            row.rejected_at = now
        elif row.rejected_at or row.inactive_at:
            row.rejected_at, row.inactive_at = "", ""     # reopened: back on the board
        # Hired -> the candidate becomes an employee master record (onboarding).
        # Before any invite is withdrawn: this may refuse (they are in People
        # already), and a Teams cancellation cannot be taken back.
        if body.stage == "hired" and not row.employee_id:
            created_employee = create_employee_from_candidate(db, row, user["email"],
                                                              worker_type=(body.worker_type or "").strip().lower())
        if body.stage in ("rejected", "applied", "screening", "hired"):
            # Rejected, hired by hand, or back before the interview: the rounds still
            # booked are withdrawn (the Teams invite too) - nobody turns up to a dead interview.
            from models import HrInterview
            from routers.hr_interviews import _cancel_round
            why = {"rejected": "Candidate rejected", "hired": "Marked hired"}.get(
                body.stage, f"Moved back to {_STAGE_WORDS[body.stage]}")
            for iv in (db.query(HrInterview).filter(HrInterview.candidate_id == row.id,
                                                     HrInterview.status == "scheduled").all()):
                _cancel_round(db, iv, row, user["email"], f"Interview canceled - {why}")
            row.interview_at = ""
        workflows.emit(db, "candidate.stage_changed", subject=row, actor=user["email"],
                       changes={"stage": (old_stage, row.stage)}, extra={"note": (body.stage_note or "").strip()})

        # One notification per stage move, to the candidate's owner (unless
        # they made the move themselves) - mirrors the items.py convention
        if row.created_by and row.created_by.lower() != user["email"].lower():
            cand_name = f"{row.first_name} {row.last_name}".strip()
            _hr_notify(db, row.created_by,
                       f"Candidate {('Hired' if body.stage == 'hired' else ('Rejected' if body.stage == 'rejected' else 'Moved'))}: {cand_name}",
                       f"{cand_name} ({row.role_title or row.department or 'candidate'}) is now in {body.stage.replace('_', ' ')}."
                       + (f"\nNote: {body.stage_note.strip()}" if (body.stage_note or '').strip() else ''),
                       ref_id=row.id, requested_by=user["email"],
                       action=hiring_bell_action(db, row.created_by, row))
        # The company's HR contact hears of every move to Offer (Neil, 12/09/2026) -
        # once: not again when they are the owner just told above.
        if body.stage == "offer":
            import hr_life_events as hle
            told = (row.created_by or "").lower() if (row.created_by or "").lower() != user["email"].lower() else ""
            hle.tell_hr_offer(db, row, user["email"], "without an offer letter", told=told)

    # Interview scheduling: record + notify the candidate owner (the daily
    # reminder job pings again on the day itself).
    if body.interview_at is not None and body.interview_at != (row.interview_at or ""):
        row.interview_at = body.interview_at.strip()
        if row.interview_at and row.created_by:
            cand_name = f"{row.first_name} {row.last_name}".strip()
            try:
                _iv = datetime.fromisoformat(row.interview_at)
                pretty = f"{_iv.strftime('%a')}, {_iv.strftime('%m/%d/%Y')} at {_iv.strftime('%I:%M %p').lstrip('0')}"
            except ValueError:
                pretty = row.interview_at
            _hr_notify(db, row.created_by, f"Interview Scheduled - {cand_name}",
                       f"{cand_name} ({row.role_title or 'candidate'}) is booked for {pretty}.",
                       ref_id=row.id, requested_by=user["email"],
                       action=hiring_bell_action(db, row.created_by, row))

    if body.email is not None:
        body.email = _check_candidate_email(body.email)
        if body.email and body.email != (row.email or "").lower():
            # The packet out for signature follows the corrected address.
            import hr_life_events as hle
            hle.reroute_hire_packet(db, row, body.email, user["email"])
    if body.first_name is not None and not body.first_name.strip():
        raise HTTPException(400, "First name can't be empty.")
    if body.expected_interview_on is not None:
        row.expected_interview_on = _check_date(body.expected_interview_on, "Expected interview date")
        import hiring_screening
        hiring_screening.follow_interview(db, row)
    if body.inactive is not None:
        if body.inactive and row.stage != "rejected":
            raise HTTPException(409, "Only a rejected candidate can be removed from the board.")
        row.inactive_at = now if body.inactive else ""
    if body.role_id is not None:
        rid = body.role_id.strip()
        if rid:
            role = _job_role_for(db, rid, (body.company if body.company is not None else row.company) or "")
            body.role_title, body.department = role.name, (role.department or body.department or row.department)
        row.role_id = rid
    if body.opening_id is not None and body.opening_id.strip() != (row.opening_id or "") or (
            body.opening_id and body.company is not None and body.company.strip() != (row.company or "")):
        op = _opening_for(db, body.opening_id, (body.company if body.company is not None else row.company) or "")
        row.opening_id = op.id if op is not None else ""
    elif body.company is not None and body.company.strip() != (row.company or "") and (row.opening_id or ""):
        row.opening_id = ""                          # another company: not that company's opening any more
    changed = []
    for key in ("first_name", "last_name", "email", "phone", "role_title",
                "department", "expected_start", "source", "company", "notes"):
        value = getattr(body, key)
        if value is not None:
            value = value.strip().lower() if key == "email" else (value if key == "notes" else value.strip())
            if key == "phone":
                value = standard_phone(value, _phone_country(db, "", body.company if body.company is not None
                                                             else row.company))
            if key in _DETAIL_WORDS and value != (getattr(row, key) or ""):
                changed.append((key, getattr(row, key) or "", value))
            setattr(row, key, value)
    if changed:
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=row.id, from_stage=row.stage, to_stage=row.stage,
                            note=_details_changed(db, changed), by_email=user["email"], created_at=now, kind="edit"))
    row.updated_at = now
    db.commit()
    db.refresh(row)
    # A role, department or company changed in Decision: the open "Decide on"
    # task follows whoever makes the final call now (Neil, 12/08/2026).
    if decision_task is None and any(getattr(body, k) is not None for k in ("role_id", "department", "company")):
        import hiring_decision
        if hiring_decision.follow(db, row, user["email"]):
            db.commit()
            db.refresh(row)
    if decision_task is not None and background is not None:
        from task_notify import notify_task_event
        background.add_task(notify_task_event, decision_task.id, "assigned", user["email"])
    out = _ser_candidate(row)
    out["canSkip"] = _may_skip(db, user, row.company)
    if created_employee:
        db.refresh(created_employee)
        out["createdEmployee"] = _pay_view(_serialize(created_employee, db=db), user, db)
    return out


class HiredAsIn(BaseModel):
    employee_id: str


@router.post("/candidates/{cid}/hired-as")
def candidate_hired_as(cid: str, body: HiredAsIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """The candidate is already in People: close their card as Hired onto that
    record (hiring_in_people). HR for the company only, like Mark Hired By
    Hand, and only for the person who has the candidate's email."""
    import hiring_in_people
    import hr_life_events as hle
    row = db.query(HrCandidate).filter(HrCandidate.id == cid).with_for_update().first()
    if row is None:
        raise HTTPException(404, "Candidate not found")
    scope = hr_scope(user, db)
    _cand_in_scope(row, scope)
    if not _may_skip(db, user, row.company):
        raise HTTPException(403, "Only HR can mark someone hired.")
    if row.stage not in hiring_in_people.OPEN_STAGES:
        raise HTTPException(409, f"They are already {_STAGE_WORDS.get(row.stage, row.stage)}.")
    emp = hiring_in_people.people_for(db, [row], scope).get(row.id)
    if emp is None or emp.id != body.employee_id:
        raise HTTPException(409, "That person's email no longer matches this candidate - reload and check.")
    if hle.active_hire_event(db, row.id):
        raise HTTPException(409, "Their offer letter or hiring packet is still open - void it first "
                                 "(on its card), then mark them hired.")
    hiring_in_people.mark_hired(db, row, emp, user["email"])
    db.commit()
    db.refresh(row)
    out = _ser_candidate(row)
    out["canSkip"], out["inPeople"] = _may_skip(db, user, row.company), None
    return out


@router.delete("/candidates/{cid}")
def delete_candidate(cid: str, user: dict = Depends(require_hr_delete), db: Session = Depends(get_db)):
    row = _cand_in_scope(db.query(HrCandidate).filter(HrCandidate.id == cid).with_for_update().first(), hr_scope(user, db))
    if row is None:
        raise HTTPException(404, "Candidate not found")
    import hr_life_events as hle
    if hle.active_hire_event(db, cid):
        raise HTTPException(409, "Their offer letter or hiring packet is still open - void it first (on its card).")
    # Nobody owes a move on a candidate who is gone: the hiring team's asks
    # about them are settled (kept in the bell, never deleted).
    import bell_settle
    import hiring_decision
    import hiring_screening
    from routers.hr_interviews import INTERVIEW_ASK
    bell_settle.settle(db, ref_id=cid, types=("custom_alert",),
                       title_prefixes=(hiring_screening.SCREEN_ASK, hiring_decision.DECIDE_ASK,
                                       hiring_decision.FINAL_CALL, INTERVIEW_ASK))
    hiring_screening.close(db, row)
    hiring_decision.close(db, row)
    from models import HrInterview
    from routers.hr_interviews import _cancel_round
    for iv in db.query(HrInterview).filter(HrInterview.candidate_id == cid, HrInterview.status == "scheduled").all():
        _cancel_round(db, iv, row, user["email"], "Interview canceled - Candidate deleted")
    db.flush()
    db.query(HrStageEvent).filter(HrStageEvent.candidate_id == cid).delete()
    db.query(HrCandidate).filter(HrCandidate.id == cid).delete()
    db.commit()
    return {"ok": True}


_RESUME_TYPES = (".pdf", ".doc", ".docx")


@router.post("/candidates/{cid}/resume")
def upload_resume(cid: str, file: UploadFile = File(...),
                  user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Resume - private hr-docs bucket, path on the record. Same storage
    helpers as Nexus Sign, so it also works on a local backend without
    Supabase (files under Generated File/). The upload is a blocking HTTP
    call and so are the queries around it, so this is a plain `def`: FastAPI
    runs it in its threadpool - never on the event loop (CLAUDE.md)."""
    from routers import esign as _es
    row = db.query(HrCandidate).filter(HrCandidate.id == cid).first()
    if not row:
        raise HTTPException(404, "Candidate not found")
    _cand_in_scope(row, hr_scope(user, db))
    name = file.filename or "resume.pdf"
    if not name.lower().endswith(_RESUME_TYPES):
        raise HTTPException(400, "Resumes can be PDF or Word files.")
    data = file.file.read()
    if not data:
        raise HTTPException(400, "That file is empty.")
    if len(data) > _MAX_DOC_BYTES:
        raise HTTPException(400, "File too large (max 15 MB)")
    safe = re.sub(r"[^a-zA-Z0-9._-]", "_", name)
    path = f"candidates/{cid}/{uuid.uuid4()}-{safe}"
    up = _es._storage_put(_DOC_BUCKET, path, data,
                          file.content_type or "application/octet-stream")
    if not up.is_success:
        raise HTTPException(424, f"Storage upload failed: {up.text[:200]}")
    row.resume_url = path
    row.updated_at = datetime.now(timezone.utc).isoformat()
    # The screeners read it from their task (Oct 15).
    if (row.screen_task_id or "").strip():
        import hiring_screening
        try:
            hiring_screening.attach_resume(db, row, name, data, file.content_type or "", user["email"])
        except Exception as e:   # noqa: BLE001 - the resume is saved either way
            print(f"[hiring] resume not attached to the screening task for {row.id}: {type(e).__name__}: {e}")
    db.commit()
    return _ser_candidate(row)


@router.get("/candidates/{cid}/resume-url")
def candidate_resume_url(cid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    from routers import esign as _es
    row = db.query(HrCandidate).filter(HrCandidate.id == cid).first()
    if not row or not row.resume_url:
        raise HTTPException(404, "No resume on file")
    _cand_in_scope(row, hr_scope(user, db))
    # Legacy rows may hold a full external URL rather than a storage path.
    if row.resume_url.startswith("http"):
        return {"url": row.resume_url, "expiresIn": 0}
    got = _es._storage_signed_url(_DOC_BUCKET, row.resume_url, 300)
    if not got.is_success:
        raise HTTPException(424, "Could not open the resume - try uploading it again.")
    return got.json()


# ── Leave tracker (Phase 6) ───────────────────────────────────────────────────

_LEAVE_TYPES = ("annual", "sick", "unpaid")
_DEFAULT_ALLOCATION = {"annual": 20.0, "sick": 10.0, "unpaid": 0.0}


class LeaveIn(BaseModel):
    employee_id: str
    leave_type:  str
    start_date:  str
    end_date:    Optional[str] = ""
    days:        float
    reason:      Optional[str] = ""


class LeaveDecision(BaseModel):
    action: str                       # approve | reject
    note:   Optional[str] = ""


class BalanceIn(BaseModel):
    employee_id: str
    year:        int
    leave_type:  str
    allocated:   float


def _ser_leave(r: HrLeaveRequest) -> dict:
    return {
        "id": r.id, "employeeId": r.employee_id, "leaveType": r.leave_type,
        "startDate": r.start_date, "endDate": r.end_date, "days": r.days,
        "reason": r.reason, "status": r.status, "decidedBy": r.decided_by,
        "decidedAt": r.decided_at, "decisionNote": r.decision_note,
        "createdAt": r.created_at,
    }


@router.get("/leave")
def list_leave(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    scope = hr_scope(user, db)
    q = db.query(HrLeaveRequest)
    if scope is not None:
        q = (q.join(NexusEmployee, NexusEmployee.id == HrLeaveRequest.employee_id)
              .filter(NexusEmployee.company.in_(scope)))
    rows = q.order_by(HrLeaveRequest.created_at.desc()).all()
    return [_ser_leave(r) for r in rows]


@router.get("/leave/balances/{employee_id}")
def leave_balances(employee_id: str, year: int, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """Allocated comes from balance rows (defaults if absent); used is computed
    from approved requests in that year so the two can never disagree."""
    _assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == employee_id).first(), hr_scope(user, db))
    alloc = dict(_DEFAULT_ALLOCATION)
    for b in db.query(HrLeaveBalance).filter(HrLeaveBalance.employee_id == employee_id,
                                             HrLeaveBalance.year == year).all():
        alloc[b.leave_type] = b.allocated
    used = {t: 0.0 for t in _LEAVE_TYPES}
    for r in db.query(HrLeaveRequest).filter(HrLeaveRequest.employee_id == employee_id,
                                             HrLeaveRequest.status == "approved").all():
        if (r.start_date or "").startswith(str(year)) and r.leave_type in used:
            used[r.leave_type] += r.days or 0
    return [{"leaveType": t, "allocated": alloc.get(t, 0), "used": used[t]} for t in _LEAVE_TYPES]


# The legacy HR Leave tracker is retired (Neil, Oct 27 2026): leave is
# requested, approved and balanced in Time Off (routers/timeclock.py,
# leave_balances.py). Its rows are kept - the GET routes above still read
# them for People > Time > Time Off > Leave History (Before Time Off) - but
# nothing writes to hr_leave_requests / hr_leave_balances any more.
_LEAVE_RETIRED = ("Leave moved to Time Off - request and approve it in Workday > Time Off "
                  "or People > Time > Time Off. Older leave stays readable in Leave History.")


@router.put("/leave/balances")
def set_balance(body: BalanceIn, user: dict = Depends(require_hr_write)):
    raise HTTPException(410, _LEAVE_RETIRED)


@router.post("/leave")
def create_leave(body: LeaveIn, user: dict = Depends(require_hr_write)):
    raise HTTPException(410, _LEAVE_RETIRED)


@router.patch("/leave/{lid}")
def decide_leave(lid: str, body: LeaveDecision, user: dict = Depends(require_hr_write)):
    raise HTTPException(410, _LEAVE_RETIRED)


# ── Employee documents (Phase 3) - PRIVATE bucket, signed URLs only ──────────

import os
import secrets
from fastapi import UploadFile, File
from models import HrDocument, HrProvisionRun, HrProvisionStep

_SUPABASE_URL         = os.getenv("SUPABASE_URL", "")
_SUPABASE_SERVICE_KEY = os.getenv("SUPABASE_SERVICE_KEY", "")
_DOC_BUCKET    = "hr-docs"
# Work-monitoring screenshots live in their OWN private bucket, not with HR
# paperwork - different data class, retention, access, egress, and blast radius.
_SHOT_BUCKET   = "time-monitoring"
_DOC_KINDS     = ("resume", "id", "contract", "certificate", "other")
_MAX_DOC_BYTES = 15 * 1024 * 1024


def _storage_headers():
    if not (_SUPABASE_URL and _SUPABASE_SERVICE_KEY):
        raise HTTPException(503, "Storage not configured - set SUPABASE_URL and SUPABASE_SERVICE_KEY")
    return {"Authorization": f"Bearer {_SUPABASE_SERVICE_KEY}", "apikey": _SUPABASE_SERVICE_KEY}


def _ser_doc(d: HrDocument) -> dict:
    return {"id": d.id, "employeeId": d.employee_id, "kind": d.kind, "fileName": d.file_name,
            "sizeBytes": d.size_bytes, "expiresOn": d.expires_on, "uploadedBy": d.uploaded_by,
            "createdAt": d.created_at, "title": d.title or ""}


def _has_comp(user: dict, db: Session) -> bool:
    """Inline hr_comp check (paystubs are salary documents). Mirrors
    require_hr_comp_read: Global Admin bypass OR an explicit hr_comp grant."""
    from auth import _module_level, _LEVELS
    if is_team_scope(hr_scope(user, db)):
        return False   # the manager tier never sees pay (Oct 6)
    return user["level"] >= _LEVELS["owner"] or _module_level(user["email"], "hr_comp", db) >= 1


@router.get("/employees/{eid}/documents")
def list_documents(eid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    _assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == eid).first(), hr_scope(user, db))
    rows = (db.query(HrDocument).filter(HrDocument.employee_id == eid)
            .order_by(HrDocument.created_at.desc()).all())
    # Paystubs and final settlement statements (exit_statement.py) are
    # comp-restricted - hidden from plain hr viewers/editors.
    if not _has_comp(user, db):
        rows = [d for d in rows if d.kind not in ("paystub", "settlement")]
    # Certifications (12/10/2026): one filed later under the same name
    # replaced this one - kept on file, shown as Replaced (hr_certifications).
    import hr_certifications
    replaced = hr_certifications.replaced_ids(rows)
    return [{**_ser_doc(d), "replaced": d.id in replaced} for d in rows]


@router.post("/employees/{eid}/documents")
def upload_document(eid: str, file: UploadFile = File(...), kind: str = Form("other"),
                    expires_on: str = Form(""), title: str = Form(""),
                    user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    # Plain `def` on purpose (as are the other uploads in this file): the
    # storage POST and the queries are blocking, and FastAPI runs a `def`
    # endpoint in its threadpool. As `async def` they froze the whole worker
    # for the length of the upload (CLAUDE.md, the Aug 2 freeze class).
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    if kind not in _DOC_KINDS:
        raise HTTPException(400, f"kind must be one of {_DOC_KINDS}")
    import hr_certifications
    title = hr_certifications.clean_title(title) if kind == hr_certifications.KIND else ""
    if kind == hr_certifications.KIND and not title:
        raise HTTPException(400, "Name the certification.")
    if hr_certifications.clean_date(expires_on) is None:
        raise HTTPException(400, "The expiry date is not a date.")
    data = file.file.read()
    if len(data) > _MAX_DOC_BYTES:
        raise HTTPException(400, "File too large (max 15 MB)")
    safe_name = re.sub(r"[^a-zA-Z0-9._-]", "_", file.filename or "document")
    path = f"{eid}/{uuid.uuid4()}-{safe_name}"
    resp = httpx.post(
        f"{_SUPABASE_URL}/storage/v1/object/{_DOC_BUCKET}/{path}",
        headers={**_storage_headers(), "Content-Type": file.content_type or "application/octet-stream"},
        content=data, timeout=60,
    )
    if not resp.is_success:
        raise HTTPException(424, f"Storage upload failed: {resp.text[:200]}")
    # The cleaned date, as update_certification stores it (People review, 12/29/2026).
    row = HrDocument(id=str(uuid.uuid4()), employee_id=eid, kind=kind,
                     file_name=file.filename or safe_name, storage_path=path,
                     size_bytes=len(data), expires_on=hr_certifications.clean_date(expires_on), title=title,
                     uploaded_by=user["email"], created_at=datetime.now(timezone.utc).isoformat())
    db.add(row)
    import hr_checklists
    hr_checklists.refresh_person(db, row.employee_id, user["email"].lower())   # an ID on file ticks now
    if kind == "certificate":
        _settle_certificates(db, row.employee_id)   # a renewed card: the one it replaces stops asking
    db.commit()
    return _ser_doc(row)


def _contract_prints_pay(db: Session, row: HrDocument) -> bool:
    """A contract HrDocument that is the sealed PDF of a pay-printing envelope
    (hr_life_events files it with the envelope's own storage path)."""
    from models import HrSignRequest
    from hr_life_events import PAPER_PREFIX
    if (row.storage_path or "").startswith(PAPER_PREFIX):
        return True     # a scanned paper packet: nobody knows what it prints (pay, bank, SSN) - locked
    return bool(row.storage_path) and db.query(HrSignRequest.id).filter(
        HrSignRequest.final_pdf_path == row.storage_path, HrSignRequest.prints_pay == 1).first() is not None


def _settle_certificates(db: Session, employee_id: str) -> None:
    """A person's certifications changed (filed, renamed, re-dated): settle
    the expiry bells nobody owes a move on any more (reminders.settle_papers
    - replaced by a later one under its name, or a later date)."""
    import hr_certifications
    import reminders
    db.flush()                       # autoflush is off: the answer must see this change
    for (did,) in (db.query(HrDocument.id).filter(HrDocument.employee_id == employee_id,
                                                  HrDocument.kind == hr_certifications.KIND).all()):
        reminders.settle_papers(db, did)


@router.get("/documents/{did}/url")
def document_url(did: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """Mint a short-lived signed URL - the bucket itself is private."""
    row = db.query(HrDocument).filter(HrDocument.id == did).first()
    if not row:
        raise HTTPException(404, "Document not found")
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == row.employee_id).first()
    _assert_scope(emp, hr_scope(user, db))
    prints_pay = row.kind == "contract" and _contract_prints_pay(db, row)
    if row.kind in ("paystub", "settlement") or prints_pay:
        people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    if hr_team_limited(user):
        # A manager opens only a direct report's paystub here (Oct 7) - their
        # other documents are not part of the team view.
        if row.kind != "paystub":
            raise HTTPException(404, "Document not found")
        _direct_report_or_404(user, emp, db)
    elif row.kind == "paystub" and not _has_comp(user, db):
        raise HTTPException(403, "Paystubs require the compensation grant")
    elif row.kind == "settlement" and not _has_comp(user, db):
        raise HTTPException(403, "This statement shows pay - Pay & Benefits access is needed")
    elif prints_pay and not _has_comp(user, db):
        # A signed offer / promotion letter filed from Nexus Sign (Oct 14).
        raise HTTPException(403, "This document shows pay - Pay & Benefits access is needed")
    # Pay on paper asks for the fresh sign-in the Paystubs list asks for
    # (People review, 12/29/2026): the list was behind it, the file was not.
    # A manager opening a direct report's paystub goes through it too.
    if row.kind in ("paystub", "settlement") or prints_pay:
        require_stepup(user, db)
    if row.kind == "contract" and row.storage_path:
        # The filed copy of an envelope with a sensitive field (a federal
        # form's SSN or bank number) is audited each time it is opened
        # (Neil, 11/02/2026) - the same event the Nexus Sign routes write.
        from models import HrSignRequest
        from routers import esign as _esign
        env = db.query(HrSignRequest).filter(HrSignRequest.final_pdf_path == row.storage_path).first()
        if env is not None:
            _esign._note_final_view(db, env, user["email"])
            db.commit()
    resp = httpx.post(
        f"{_SUPABASE_URL}/storage/v1/object/sign/{_DOC_BUCKET}/{row.storage_path}",
        headers=_storage_headers(), json={"expiresIn": 300}, timeout=15,
    )
    if not resp.is_success:
        raise HTTPException(424, f"Could not sign URL: {resp.text[:200]}")
    return {"url": f"{_SUPABASE_URL}/storage/v1{resp.json()['signedURL']}", "expiresIn": 300}


class CertificationUpdate(BaseModel):
    title:      Optional[str] = None
    expires_on: Optional[str] = None


@router.patch("/documents/{did}")
def update_certification(did: str, body: CertificationUpdate, user: dict = Depends(require_hr_write),
                         db: Session = Depends(get_db)):
    """Name or re-date a certification (12/10/2026, hr_certifications) - one
    filed before names existed, an Ask HR attachment, or a typo. The file
    stays; a renewed card is filed as a new certification under the same
    name, which replaces this one."""
    import hr_certifications
    row = db.query(HrDocument).filter(HrDocument.id == did).first()
    if not row:
        raise HTTPException(404, "Document not found")
    _assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == row.employee_id).first(), hr_scope(user, db))
    if row.kind != hr_certifications.KIND:
        raise HTTPException(400, "Only a certification is changed here.")
    if body.title is not None:
        title = hr_certifications.clean_title(body.title)
        if not title:
            raise HTTPException(400, "Name the certification.")
        row.title = title
    if body.expires_on is not None:
        day = hr_certifications.clean_date(body.expires_on)
        if day is None:
            raise HTTPException(400, "The expiry date is not a date.")
        row.expires_on = day
    _settle_certificates(db, row.employee_id)
    db.commit()
    return _ser_doc(row)


@router.delete("/documents/{did}")
def delete_document(did: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    row = db.query(HrDocument).filter(HrDocument.id == did).first()
    if not row:
        return {"ok": True}
    _assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == row.employee_id).first(), hr_scope(user, db))
    prints_pay = row.kind == "contract" and _contract_prints_pay(db, row)
    if row.kind in ("paystub", "settlement") or prints_pay:
        people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    if row.kind in ("paystub", "settlement") and not _has_comp(user, db):
        raise HTTPException(403, "Paystubs require the compensation grant")
    # The same pay rule as opening it (People review, 12/29/2026): a signed
    # offer that prints pay could be deleted by someone who may not read it.
    if prints_pay and not _has_comp(user, db):
        raise HTTPException(403, "This document shows pay - Pay & Benefits access is needed")
    # The file goes first and the row only once it is gone (11/02/2026, the
    # legal pass): a failed storage delete used to drop the row anyway and
    # leave the document in the bucket with nothing pointing at it. A file
    # another record still uses (a signed envelope's sealed PDF filed on the
    # person's Documents tab, a duplicate row) stays: only this row goes.
    if row.storage_path and not _hr_doc_path_shared(db, row.storage_path, row.id):
        try:
            resp = httpx.request("DELETE", f"{_SUPABASE_URL}/storage/v1/object/{_DOC_BUCKET}/{row.storage_path}",
                                 headers=_storage_headers(), timeout=30)
        except httpx.HTTPError:
            raise HTTPException(503, "The file could not be deleted from storage right now. Try again in a moment.")
        if not (resp.is_success or resp.status_code == 404 or _storage_not_found(resp)):
            raise HTTPException(503, "The file could not be deleted from storage right now. Try again in a moment.")
    db.delete(row)
    db.flush()
    import reminders
    reminders.settle_papers(db, did)   # a deleted document asks for nothing (bell_settle)
    db.commit()
    return {"ok": True}


# Every hr-docs column that can name the same object as an HrDocument row.
_HR_DOC_PATH_REFS = (
    ("hr_documents", "storage_path"), ("hr_sign_requests", "final_pdf_path"),
    ("hr_sign_requests", "pdf_storage_path"), ("hr_sign_documents", "storage_path"),
    ("hr_sign_uploads", "storage_path"), ("hr_sign_drafts", "file_path"),
    ("hr_mailbox_exports", "storage_path"),
)


def _hr_doc_path_shared(db: Session, path: str, doc_id: str) -> bool:
    """Does any record other than HrDocument `doc_id` use this hr-docs path?
    One query; on any error the answer is yes - the file is kept."""
    from sqlalchemy import text as _text
    parts = []
    for table, col in _HR_DOC_PATH_REFS:
        extra = " AND id <> :doc_id" if table == "hr_documents" else ""
        parts.append(f"SELECT 1 AS hit FROM {table} WHERE {col} = :path{extra}")
    try:
        return db.execute(_text(" UNION ALL ".join(parts) + " LIMIT 1"),
                          {"path": path, "doc_id": doc_id}).first() is not None
    except Exception:
        db.rollback()
        return True


def _storage_not_found(resp) -> bool:
    """Supabase storage answers a missing object with HTTP 400 and a body that
    says not found; any other 400 (or a 401 / 403) is a real refusal."""
    if resp.status_code != 400:
        return False
    try:
        body = resp.text or ""
    except Exception:
        return False
    low = body.lower()
    return "not_found" in low or "not found" in low or '"404"' in low


# ── Paystubs - HrDocument rows with kind="paystub", hr_comp-gated ────────────
# Employees see/download their own via /myhr/paystubs (routers/myhr.py).

# ── Federal forms from the person record (Neil, 11/02/2026) ─────────────────
# One form - the W-4, the I-9 or the Direct Deposit Authorization - sent by
# itself to someone already in People, by HR++ for their company (the HR
# contact, an administrator or owner, a Full People grant inside their reach;
# hr_access.is_hr_for_company) and never for your own record. The same builder
# the hiring packet uses (hr_packet_docs.federal_documents) prepares the form;
# the person signs first, HR second on the I-9; link_kind 'federal_form' with
# link_id "<employee id>:<kind>" is how the signing hooks and the checklist
# signals know which form it was. The signed PDF files under the person's
# Egnyte folder: Paystubs & Compensation (W-4, direct deposit) or Internal &
# Confidential (I-9) - two of its six subfolders (12/09/2026).

class FederalFormSendIn(BaseModel):
    kind: str


def _federal_status_rows() -> list:
    import federal_forms
    from federal_forms import editions
    out = []
    for kind, spec in federal_forms.FORMS.items():
        st = editions.status(kind)
        src = spec.get("source_url", "")
        out.append({"kind": kind, "title": spec["title"], "edition": spec["edition"],
                    "editionLabel": spec["editionLabel"], "expires": st["expires"], "state": st["state"],
                    "message": st["message"], "roles": list(spec["roles"]),
                    "sourceUrl": src if src.startswith("http") else ""})
    return out


@router.get("/federal-forms/status")
def federal_forms_status(user: dict = Depends(require_hr_read)):
    """Settings > Hiring & Onboarding: each bundled form's edition and whether
    it is current, expiring or expired (read-only; updating an edition is a
    code change - docs/Federal-Forms.md)."""
    from federal_forms import editions
    return {"forms": _federal_status_rows(), "today": editions.date.today().strftime("%m/%d/%Y")}


@router.post("/employees/{eid}/federal-forms/send")
def send_federal_form(eid: str, body: FederalFormSendIn, request: Request,
                      user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    import federal_forms
    import hr_access
    import hr_checklists as hc
    import hr_life_events as hle
    import hr_packet_docs as hpd
    from models import HrSignRequest
    from routers import esign
    kind = (body.kind or "").strip()
    if kind not in federal_forms.FORMS:
        raise HTTPException(400, "Pick Form W-4, Form I-9 or the Direct Deposit Authorization.")
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    me = (user["email"] or "").lower()
    if me == (emp.work_email or "").lower() or me == (emp.personal_email or "").lower():
        raise HTTPException(403, "You cannot send yourself a federal form - ask HR.")
    if not hr_access.is_hr_for_company(db, user, emp.company or ""):
        raise HTTPException(403, "Only HR for this person's company sends federal forms - the company's HR contact, "
                                 "an administrator, or a Full People grant that covers it.")
    if emp.status not in ("active", "onboarding"):
        raise HTTPException(409, "This person is not active in People.")
    country = hle.country_of(db, emp.company or "") or (emp.country or "").upper()[:2]
    if not hpd.federal_applies(country, hle.worker_type_of(emp.employment_type)):
        raise HTTPException(400, "Federal forms are for employees of a US company. Contractors use the W-9; "
                                 "another country's paperwork is its own hiring packet.")
    spec = federal_forms.FORMS[kind]
    # Someone in People signs with their work email when they have one (an
    # internal signer, inside Nexus); a hire not yet provisioned gets the
    # link at their personal email.
    to_email = (emp.work_email or emp.personal_email or "").strip().lower()
    if not to_email:
        raise HTTPException(409, "This person has no email in People to send the form to.")
    link_id = f"{eid}:{kind}"
    if (db.query(HrSignRequest.id).filter(HrSignRequest.link_kind == hle.FEDERAL_LINK_KIND,
                                          HrSignRequest.link_id == link_id, HrSignRequest.status == "pending")
            .first()) is not None:
        raise HTTPException(409, f"A {spec['title']} is already out for {emp.first_name} to sign - void it in "
                                 f"Nexus Sign first if it must go again.")
    name = (emp.display_name or f"{emp.first_name} {emp.last_name}").strip()
    kind_of_person = "internal" if to_email == (emp.work_email or "").lower() else "external"
    parties = [esign.PartyIn(role_key="employee", name=name, email=to_email, kind=kind_of_person, ordinal=1,
                             party_role="signer", title=emp.job_title or "")]
    hr_key = ""
    if "hr" in spec["roles"]:
        ent = db.query(HrEntity).filter(HrEntity.id == emp.company).first() if emp.company else None
        hr_email = (hc.resolve_owner(db, "hr", emp, hc.role_owners(db, emp.company or ""), ent) or "").lower()
        if not hr_email or hr_email == to_email or hr_email == (emp.work_email or "").lower():
            hr_email = me                      # the sender is HR++ for this company
        hr_person = hpd.person(db, hr_email)
        hr_key = "hr"
        parties.append(esign.PartyIn(role_key="hr", email=hr_email, kind="internal", ordinal=2, party_role="signer",
                                     name=((hr_person.display_name or f"{hr_person.first_name} {hr_person.last_name}").strip()
                                           if hr_person else hr_email),
                                     title=(hr_person.job_title if hr_person else "") or ""))
    ent = db.query(HrEntity).filter(HrEntity.id == emp.company).first() if emp.company else None
    try:
        docs = hpd.federal_documents(db, kinds=[kind], entity=ent, start_date=emp.start_date or "",
                                     person_key="employee", hr_key=hr_key)
    except hpd.FederalFormProblem as e:
        raise HTTPException(400, str(e))
    except hle.PacketError as e:
        raise HTTPException(e.status, str(e))
    # Where the signed copy files: the person's folder, a form subfolder.
    # Resolved only when Egnyte is connected; '' = Nexus Sign's own fallback.
    folder = ""
    try:
        import egnyte_wiring
        import services.egnyte as svc
        if svc.configured():
            folder = egnyte_wiring.person_subfolder(egnyte_wiring.provision_person_folder(emp, db),
                                                    hpd.federal_subfolder(kind))
    except Exception as e:   # noqa: BLE001 - filing is best effort, sending is not
        print(f"[federal-forms] person folder for {eid} not resolved: {e}")
    title = f"{spec['title']} - {name}"
    ip, ua = esign._client_meta(request)
    try:
        out = esign.envelope_from_documents(
            db, user, documents=docs, parties=parties, title=title, employee_id=eid, entity_id=emp.company or "",
            message="", ip=ip, user_agent=ua, excluded_ack=True, document_class="employment",
            link_kind=hle.FEDERAL_LINK_KIND, link_id=link_id, sender_signs_first=False, egnyte_folder=folder)
    except HTTPException:
        hpd.federal_discard(docs)      # a refused send leaves no flat PDF behind
        raise
    return {**out, "requestId": out["id"], "kind": kind, "title": title}


@router.get("/employees/{eid}/paystubs")
def list_paystubs(eid: str, user: dict = Depends(require_comp_read_or_manager),
                  _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    _assert_scope(emp, hr_scope(user, db))
    if hr_team_limited(user):
        _direct_report_or_404(user, emp, db)   # a manager: direct reports only (Oct 7)
    rows = (db.query(HrDocument)
            .filter(HrDocument.employee_id == eid, HrDocument.kind == "paystub")
            .order_by(HrDocument.created_at.desc()).all())
    return [_ser_doc(d) for d in rows]


@router.post("/employees/{eid}/paystubs")
def upload_paystub(eid: str, file: UploadFile = File(...), period: str = Form(""),
                   user: dict = Depends(require_hr_comp_write), db: Session = Depends(get_db)):
    """One paystub PDF per pay period; `period` becomes the display name
    (e.g. "Jun 16 – Jun 30, 2026")."""
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    data = file.file.read()
    if len(data) > _MAX_DOC_BYTES:
        raise HTTPException(400, "File too large (max 15 MB)")
    safe_name = re.sub(r"[^a-zA-Z0-9._-]", "_", file.filename or "paystub.pdf")
    path = f"paystubs/{eid}/{uuid.uuid4()}-{safe_name}"
    resp = httpx.post(
        f"{_SUPABASE_URL}/storage/v1/object/{_DOC_BUCKET}/{path}",
        headers={**_storage_headers(), "Content-Type": file.content_type or "application/pdf"},
        content=data, timeout=60,
    )
    if not resp.is_success:
        raise HTTPException(424, f"Storage upload failed: {resp.text[:200]}")
    display = f"Paystub - {period.strip()}" if period.strip() else (file.filename or "Paystub")
    row = HrDocument(id=str(uuid.uuid4()), employee_id=eid, kind="paystub",
                     file_name=display[:200], storage_path=path,
                     size_bytes=len(data), expires_on="",
                     uploaded_by=user["email"], created_at=datetime.now(timezone.utc).isoformat())
    db.add(row)
    db.commit()
    return _ser_doc(row)


# ── Employee requests ("Ask HR" on My HR) - list + resolve ───────────────────
# Ask HR is a ticket now (Neil, Oct 27 2026, hr_tickets.py): new requests are
# confidential HR tickets and every open old one was moved into one. These
# routes stay for the old rows - Earlier Requests, read-only; a moved row
# carries `ticketId` and can no longer be resolved here.
from models import HrSelfRequest


def _req_in_scope(db: Session, r: HrSelfRequest, scope) -> HrSelfRequest:
    """Ask-HR requests carry only the requester's email - resolve it to their
    employee row for the company check. No employee row = unrestricted-only."""
    if scope is None:
        return r
    emp = (db.query(NexusEmployee)
           .filter(func.lower(NexusEmployee.work_email) == (r.employee_email or "").lower()).first())
    if not _in_scope(emp, scope):
        raise HTTPException(404, "Request not found")
    return r


def _hr_reads_request(db: Session, user: dict, r: HrSelfRequest, memo: Optional[dict] = None) -> bool:
    """Ask HR is HR's (People review, 11/11/2026): an old Ask HR request - many
    now confidential HR tickets - is read only by HR for the requester's
    company (hr_access: its HR contact, an administrator, Full People), the
    rule ticket_confidential.may_read applies to the ticket. A People viewer
    or editor grant alone no longer opens them."""
    import hr_access
    # One read a requester, not one a row (People review, 12/29/2026): the
    # list asked for the same person's company for every request of theirs.
    who = ("company", (r.employee_email or "").lower())
    if memo is not None and who in memo:
        company = memo[who]
    else:
        emp = (db.query(NexusEmployee.company)
               .filter(func.lower(NexusEmployee.work_email) == who[1]).first())
        company = (emp[0] or "") if emp else ""
        if memo is not None:
            memo[who] = company
    if memo is not None and company in memo:
        return memo[company]
    ok = hr_access.is_hr_for_company(db, user, company)
    if memo is not None:
        memo[company] = ok
    return ok


def _assert_hr_reads_request(db: Session, user: dict, r: HrSelfRequest) -> None:
    if not _hr_reads_request(db, user, r):
        raise HTTPException(404, "Request not found")


@router.get("/requests")
def list_self_requests(status: str = "", user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    scope = hr_scope(user, db)
    q = db.query(HrSelfRequest)
    if scope is not None:
        q = (q.join(NexusEmployee,
                    func.lower(NexusEmployee.work_email) == func.lower(HrSelfRequest.employee_email))
              .filter(NexusEmployee.company.in_(scope)))
    if status:
        q = q.filter(HrSelfRequest.status == status)
    rows = q.order_by(HrSelfRequest.created_at.desc()).limit(200).all()
    memo: dict = {}
    rows = [r for r in rows if _hr_reads_request(db, user, r, memo)]
    return [{"id": r.id, "email": r.employee_email, "name": r.employee_name,
             "type": r.type, "message": r.message, "status": r.status,
             "attachmentName": r.attachment_name or "",
             "response": r.response or "", "resolvedBy": r.resolved_by or "",
             "resolvedAt": r.resolved_at or "", "createdAt": r.created_at,
             "ticketId": r.ticket_id or ""} for r in rows]


@router.get("/requests/{rid}/attachment-url")
def self_request_attachment_url(rid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    r = db.query(HrSelfRequest).filter(HrSelfRequest.id == rid).first()
    if not r or not r.attachment_path:
        raise HTTPException(404, "No attachment")
    _req_in_scope(db, r, hr_scope(user, db))
    _assert_hr_reads_request(db, user, r)
    resp = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/sign/{_DOC_BUCKET}/{r.attachment_path}",
                      headers=_storage_headers(), json={"expiresIn": 300}, timeout=15)
    if not resp.is_success:
        raise HTTPException(424, "Could not sign URL")
    return {"url": f"{_SUPABASE_URL}/storage/v1{resp.json()['signedURL']}", "expiresIn": 300}


class AttachToEmployeeIn(BaseModel):
    kind: str = "other"


@router.post("/requests/{rid}/attach-to-employee")
def attach_request_to_employee(rid: str, body: AttachToEmployeeIn,
                               user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """One click: copy the employee's attached file into their official HR
    document set (storage copy + HrDocument row) - nothing to re-upload."""
    r = db.query(HrSelfRequest).filter(HrSelfRequest.id == rid).first()
    if not r or not r.attachment_path:
        raise HTTPException(404, "No attachment on this request")
    emp = (db.query(NexusEmployee)
           .filter(func.lower(NexusEmployee.work_email) == (r.employee_email or "").lower()).first())
    if not emp:
        raise HTTPException(404, "No employee record for this request")
    _assert_scope(emp, hr_scope(user, db))
    _assert_hr_reads_request(db, user, r)
    kind = body.kind if body.kind in _DOC_KINDS else "other"
    fname = r.attachment_name or "document"
    dest = f"{emp.id}/{uuid.uuid4()}-{re.sub(r'[^a-zA-Z0-9._-]', '_', fname)}"
    resp = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/copy",
                      headers={**_storage_headers(), "Content-Type": "application/json"},
                      json={"bucketId": _DOC_BUCKET, "sourceKey": r.attachment_path,
                            "destinationKey": dest}, timeout=30)
    if not resp.is_success:
        raise HTTPException(424, f"Storage copy failed: {resp.text[:200]}")
    row = HrDocument(id=str(uuid.uuid4()), employee_id=emp.id, kind=kind,
                     file_name=fname, storage_path=dest, size_bytes=0, expires_on="",
                     uploaded_by=user["email"], created_at=datetime.now(timezone.utc).isoformat())
    db.add(row)
    import hr_checklists
    hr_checklists.refresh_person(db, row.employee_id, user["email"].lower())   # an ID on file ticks now
    if kind == "certificate":
        _settle_certificates(db, row.employee_id)   # a renewed card: the one it replaces stops asking
    db.commit()
    return _ser_doc(row)


class ResolveRequestIn(BaseModel):
    response: str = ""


@router.patch("/requests/{rid}")
def resolve_self_request(rid: str, body: ResolveRequestIn,
                         user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    r = db.query(HrSelfRequest).filter(HrSelfRequest.id == rid).first()
    if not r:
        raise HTTPException(404, "Request not found")
    _req_in_scope(db, r, hr_scope(user, db))
    _assert_hr_reads_request(db, user, r)
    if r.ticket_id:
        raise HTTPException(409, "This request moved into an HR ticket - answer it on the ticket.")
    r.status = "resolved"
    r.response = (body.response or "").strip()[:2000]
    r.resolved_by = user["email"]
    r.resolved_at = datetime.now(timezone.utc).isoformat()
    # Tell the employee (server-side notification; shows on their bell + My HR).
    db.add(NexusNotification(
        id=str(uuid.uuid4()), type="hr_request_resolved", recipient=r.employee_email,
        title="HR Resolved Your Request",
        body=(r.response or "Your request to HR has been handled.")[:300],
        ref_id=r.id, action="", actioned=False, read_by="",
        company=notification_company(db, r.employee_email),
        created_at=datetime.now(timezone.utc).isoformat()))
    db.commit()
    return {"ok": True}


# ── Provisioning engine (Phase 4): one click -> M365 account ─────────────────

_AZ_TENANT = os.getenv("AZURE_TENANT_ID", "")
_AZ_CLIENT = os.getenv("AZURE_CLIENT_ID", "")
_AZ_SECRET = os.getenv("AZURE_CLIENT_SECRET", "")
_GRAPH = "https://graph.microsoft.com/v1.0"


def _entra_writes_enabled() -> bool:
    """Whether this environment may WRITE to Entra (profile writeback, Push to
    Entra, the two-way sync's push phase). Dev and prod share one tenant and one
    Graph app, so dev's test profiles ("Tester", "Global Admin", unleveled
    titles) were being pushed over the real directory - two two-way syncs run
    from dev.nexus on 09/09/2026 rewrote 55 people's titles, and every profile
    edit on dev did the same one row at a time. Only prod is the source of
    truth for Entra: on Azure, a site name without "dev" (same substring rule
    as app_url.py, slot-swap safe); localhost and dev never write. Pulling from
    M365 stays allowed everywhere - it only reads and backfills.
    NEXUS_ENTRA_WRITEBACK=true/false overrides either way (a deliberate lever,
    never a default)."""
    flag = os.getenv("NEXUS_ENTRA_WRITEBACK", "").strip().lower()
    if flag in ("true", "1", "yes"):
        return True
    if flag in ("false", "0", "no"):
        return False
    site = os.getenv("WEBSITE_SITE_NAME", "").strip().lower()
    return bool(site) and "dev" not in site


_ENTRA_WRITES_OFF_MSG = ("Entra writes are off on this environment - only production "
                         "pushes profiles to Microsoft 365, so test data never overwrites "
                         "the real directory.")


def _graph_token() -> str:
    if not all([_AZ_TENANT, _AZ_CLIENT, _AZ_SECRET]):
        raise HTTPException(503, "Provisioning not configured - set AZURE_TENANT_ID/CLIENT_ID/CLIENT_SECRET")
    resp = httpx.post(
        f"https://login.microsoftonline.com/{_AZ_TENANT}/oauth2/v2.0/token",
        data={"grant_type": "client_credentials", "client_id": _AZ_CLIENT,
              "client_secret": _AZ_SECRET, "scope": "https://graph.microsoft.com/.default"},
        timeout=15,
    )
    if 400 <= resp.status_code < 500:
        # A wrong or expired secret is a setup problem, not a network blip to
        # retry (it surfaced as "Teams did not answer (HTTPStatusError)").
        # 424, not 502 (People review, 12/29/2026): the network in front
        # swaps a 502's body for its own page - see push_to_entra.
        raise HTTPException(424, f"Microsoft sign-in for Nexus failed ({resp.status_code}) - check "
                                 "AZURE_CLIENT_SECRET on the API (it may have expired).")
    resp.raise_for_status()
    return resp.json()["access_token"]


# Human labels Entra admins expect in the freeform employeeType attribute
_EMPLOYEE_TYPE_LABEL = {"full_time": "Full-time", "part_time": "Part-time",
                        "contractor": "Contractor", "intern": "Intern"}

# Nexus employee fields whose edit means the linked Entra user is now stale
ENTRA_MAPPED_FIELDS = {"first_name", "last_name", "job_title", "department", "phone",
                       "location", "employee_code", "employment_type", "start_date",
                       "company", "personal", "manager_email",
                       # Microsoft 365 contact info (Oct 7, m365_profile_sync.py)
                       "office_phone", "street_address", "city", "state", "postal_code", "country"}


def _m365_job_title(title: str) -> str:
    """Level markers stay in Nexus, never in Entra. Nexus job titles carry a
    trailing level ('Site Manager I', 'IT Development Associate 1') that maps
    pay/roles internally - but pushed to M365 verbatim, each variant reads as a
    DIFFERENT job title and splits one role into fake hierarchy tiers in org
    views. Strip a trailing arabic or roman marker (separator required, so
    'MIX' or 'Level 2 Technician' are untouched; roman is uppercase-only).
    A title that IS only a marker is sent as-is rather than blanked."""
    t = " ".join((title or "").split())
    out = re.sub(r"[\s\-#]+(?:\d{1,3}|[IVX]{1,4})$", "", t).strip(" -")
    return out or t


def _graph_writeback(token: str, emp, db: Optional[Session] = None, left_out: Optional[list] = None) -> list:
    """Push the editable profile attributes from Nexus back onto the linked Entra
    user (the reverse of Sync-from-M365). Only sends fields that have a value, so
    an empty Nexus field never wipes an existing Entra one. Returns the attribute
    names written; `left_out`, when given, gets the ones Microsoft would not take
    (an admin's phones). Needs User.ReadWrite.All (already consented for provisioning)."""
    first = (emp.first_name or "").strip()
    last  = (emp.last_name or "").strip()
    # Same rule as every other attribute below: only send names that have a
    # value, so a blank Nexus first/last never WIPES the existing Entra name.
    payload = {}
    if first:
        payload["givenName"] = first
    if last:
        payload["surname"] = last
    if (first or last) and emp.status != "offboarded":     # a leaver keeps "Z #Inactive ..."
        payload["displayName"] = f"{first} {last}".strip()
    company_name = ""
    if db is not None and (emp.company or "").strip():
        from models import HrEntity
        ent = db.query(HrEntity).filter(HrEntity.id == emp.company).first()
        company_name = (ent.name if ent else "") or ""
    # streetAddress is the WORK address M365 shows in contact info (Oct 7) -
    # it used to be filled from the HOME address in `personal`, which put
    # people's home addresses in the company directory.
    from countries import country_name
    for attr, value in (("jobTitle", _m365_job_title(emp.job_title)), ("department", emp.department),
                        ("mobilePhone", emp.phone), ("officeLocation", emp.location),
                        ("employeeId", emp.employee_code),
                        ("employeeType", _EMPLOYEE_TYPE_LABEL.get(emp.employment_type or "", "")),
                        ("companyName", company_name),
                        ("streetAddress", " ".join((emp.street_address or "").split())[:1024]),
                        ("city", emp.city), ("state", emp.state), ("postalCode", emp.postal_code),
                        ("country", country_name(emp.country or "") or (emp.country or ""))):
        v = (value or "").strip()
        if v:
            payload[attr] = v
    if (emp.office_phone or "").strip():
        payload["businessPhones"] = [emp.office_phone.strip()]
    # Graph wants a full DateTimeOffset for hire date, not a bare ISO date
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", (emp.start_date or "").strip()):
        payload["employeeHireDate"] = f"{emp.start_date.strip()}T00:00:00Z"
    import m365_profile_sync
    try:
        refused = m365_profile_sync.patch_user(token, emp.m365_id, payload)
    except RuntimeError as e:
        raise RuntimeError(f"Entra write-back failed: {str(e)[:200]}") from e
    # An admin's phones are Entra's to change (m365_profile_sync.ADMIN_LOCKED):
    # the rest landed, the caller says which were left out.
    if left_out is not None:
        left_out.extend(refused)
    return [k for k in payload if k not in refused]


def _graph_set_manager(token: str, emp) -> Optional[bool]:
    """Point the Entra manager edge at emp.manager_email. Best-effort: None = no
    manager set on the profile, True/False = the $ref write's result."""
    if not (emp.manager_email or "").strip():
        return None
    try:
        mgr = httpx.get(f"{_GRAPH}/users/{emp.manager_email}",
                        headers={"Authorization": f"Bearer {token}"}, timeout=20)
        mid = mgr.json().get("id") if mgr.is_success else None
        if not mid:
            return False
        ref = httpx.put(f"{_GRAPH}/users/{emp.m365_id}/manager/$ref",
                        headers={"Authorization": f"Bearer {token}"},
                        json={"@odata.id": f"{_GRAPH}/users/{mid}"}, timeout=20)
        return ref.is_success
    except Exception:
        return False


# Graph only returns internal SKU part numbers - map the ones in our tenant to
# the names the M365 admin center shows (Microsoft's product-identifier list)
_SKU_NAMES = {
    "O365_BUSINESS_ESSENTIALS":   "Microsoft 365 Business Basic",
    "O365_BUSINESS_PREMIUM":      "Microsoft 365 Business Standard",
    "SPB":                        "Microsoft 365 Business Premium",
    "EXCHANGESTANDARD":           "Exchange Online (Plan 1)",
    "EXCHANGEENTERPRISE":         "Exchange Online (Plan 2)",
    "POWER_BI_PRO":               "Power BI Pro",
    "POWER_BI_STANDARD":          "Power BI (free)",
    "FLOW_FREE":                  "Power Automate Free",
    "POWERAPPS_DEV":              "Power Apps for Developer",
    "Microsoft_Teams_Rooms_Basic": "Microsoft Teams Rooms Basic",
    "CCIBOTS_PRIVPREV_VIRAL":     "Copilot Studio Viral Trial",
    "ENTERPRISEPACK":             "Office 365 E3",
    "SPE_E3":                     "Microsoft 365 E3",
    "SPE_E5":                     "Microsoft 365 E5",
    "Microsoft_Fabric_(Free)":    "Microsoft Fabric (Free)",
}
# The license every new employee gets by default (Visesh, Jun 13)
_DEFAULT_SKU_PART = "O365_BUSINESS_ESSENTIALS"


@router.get("/provision/skus")
def list_skus(user: dict = Depends(require_hr_write)):
    token = _graph_token()
    resp = httpx.get(f"{_GRAPH}/subscribedSkus", headers={"Authorization": f"Bearer {token}"}, timeout=20)
    if not resp.is_success:
        raise HTTPException(424, f"Graph error: {resp.text[:200]}")
    out = []
    for s in resp.json().get("value", []):
        total = s.get("prepaidUnits", {}).get("enabled", 0)
        used  = s.get("consumedUnits", 0)
        part  = s.get("skuPartNumber") or ""
        out.append({"skuId": s.get("skuId"), "skuPartNumber": part,
                    "displayName": _SKU_NAMES.get(part, part.replace("_", " ").title()),
                    "isDefault": part == _DEFAULT_SKU_PART,
                    "available": max(0, total - used), "total": total})
    # Default first, then named products, then the rest - all alphabetical
    out.sort(key=lambda s: (not s["isDefault"], s["skuPartNumber"] not in _SKU_NAMES, s["displayName"].lower()))
    return out


from typing import List


class ProvisionIn(BaseModel):
    work_email:      str
    license_sku_id:  Optional[str] = ""          # legacy single-select
    license_sku_ids: Optional[List[str]] = None  # multi-select (admin-center style)
    usage_location:  Optional[str] = ""          # ISO 3166 alpha-2 - blank = where they work (nobody is asked)


@router.post("/employees/{eid}/provision")
def provision_employee(eid: str, body: ProvisionIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    # Never through Act As (Neil, 12/29/2026): pay, a person's own record and
    # a Microsoft account are not opened while acting as someone.
    people_guard.refuse_acting(user, "Provision")
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    if emp.m365_id:
        raise HTTPException(400, "Employee already has an M365 account - provisioning is one-time")
    upn = body.work_email.strip().lower()
    if not re.fullmatch(r"[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}", upn):
        raise HTTPException(400, "work_email must be a valid address in your tenant domain")
    # Provision only CREATES an account (Neil, 12/28/2026): never for a guest or
    # someone who left, and never over an address Microsoft 365 already holds -
    # that one is linked instead (m365_link.py). Asked before a run is recorded,
    # so "already exists" no longer leaves a failed run behind.
    import m365_link
    if not m365_link.staff(emp):
        raise HTTPException(400, "Provision creates a company Microsoft 365 account - it is for current staff, "
                                 "not a guest, an outside record or someone who has left.")
    # The profile save's rule (People review, 12/29/2026): never an address
    # another live person holds - the new account would be shared by two records.
    if (db.query(NexusEmployee.id)
          .filter(func.lower(NexusEmployee.work_email) == upn, NexusEmployee.id != emp.id).first()):
        raise HTTPException(409, f"{upn} is already the work email of another person in People")
    try:
        taken = m365_link.lookup(_graph_token(), upn)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(424, f"Microsoft 365 did not answer - nothing was created. ({str(e)[:120]})")
    if taken:
        raise HTTPException(409, f"{upn} already has a Microsoft 365 account. Link it instead - Provision only creates new accounts.")
    usage_location = (body.usage_location or "").strip().upper()
    if not usage_location:
        from holiday_policies import person_country
        ent = db.query(HrEntity).filter(HrEntity.id == emp.company).first() if emp.company else None
        usage_location = person_country(emp, ent.country if ent else "") or "US"
    if not re.fullmatch(r"[A-Z]{2}", usage_location):
        raise HTTPException(400, "usage_location must be a 2-letter country code")

    now = datetime.now(timezone.utc).isoformat()
    run = HrProvisionRun(id=str(uuid.uuid4()), employee_id=eid, status="running",
                         started_by=user["email"], started_at=now)
    db.add(run)
    steps = {}
    # No Asana step (12/05/2026): the workspace is gone (Sep 2026). Runs made
    # before this keep their "asana" row as a record.
    for i, name in enumerate(["m365_user", "m365_license", "m365_manager", "m365_team", "ignite", "password_email", "welcome_email"]):
        s = HrProvisionStep(id=str(uuid.uuid4()), run_id=run.id, step=name, status="pending", ordinal=i)
        db.add(s)
        steps[name] = s
    db.commit()

    temp_password = "Gn-" + secrets.token_urlsafe(9)
    token = None
    user_id = None
    failed = False

    # 1) Create the account
    try:
        token = _graph_token()
        resp = httpx.post(f"{_GRAPH}/users", headers={"Authorization": f"Bearer {token}"}, json={
            "accountEnabled": True,
            "displayName": f"{emp.first_name} {emp.last_name}".strip(),
            "givenName": emp.first_name, "surname": emp.last_name or "",
            "mailNickname": upn.split("@", 1)[0].replace(".", ""),
            "userPrincipalName": upn,
            "usageLocation": usage_location,
            "jobTitle": _m365_job_title(emp.job_title) or None,
            "department": emp.department or None,
            "mobilePhone": emp.phone or None,
            "officeLocation": emp.location or None,
            "passwordProfile": {"password": temp_password, "forceChangePasswordNextSignIn": True},
        }, timeout=30)
        if resp.is_success:
            user_id = resp.json()["id"]
            was_email = (emp.work_email or "").strip().lower()
            emp.m365_id = user_id
            emp.work_email = upn
            steps["m365_user"].status = "ok"
            steps["m365_user"].detail = f"Account {upn} created"
            # The record held another address (Neil, 12/29/2026): pay, the
            # tier, the groups and their reports follow it to the new one in
            # the same commit, as on a profile save. In a savepoint, so a
            # problem there never loses the link to the account just made.
            moved_access = False
            if was_email and was_email != upn:
                sp = db.begin_nested()
                try:
                    move_pay_to_email(db, was_email, upn)
                    moved_access = move_access_to_email(db, was_email, upn, emp.id)
                    sp.commit()
                except Exception as e:
                    sp.rollback()
                    moved_access = False
                    print(f"[provision] {eid}: access not moved to the new address: {type(e).__name__}")
                    steps["m365_user"].detail += f" - their pay and access are still under {was_email}"
            # Kept at once (People review, 12/29/2026): a later step that
            # fails can never leave the account Microsoft just made unlinked.
            db.commit()
            if moved_access:   # the tier and grants are cached by address
                import auth
                import leaver_cleanup
                leaver_cleanup.forget([was_email, upn])
                for em in (was_email, upn):
                    auth.invalidate_external_cache(em)
            try:
                adopt_pending_pay(db, emp, user["email"])
                db.commit()
            except Exception as e:
                db.rollback()
                print(f"[provision] {eid}: pay waiting on the record was not adopted: {type(e).__name__}")   # never the figures
        else:
            raise RuntimeError(resp.text[:300])
    except Exception as e:
        steps["m365_user"].status = "failed"
        steps["m365_user"].detail = str(e)[:400]
        failed = True

    # 2) Licenses - one assignLicense call for the whole set (a mailbox-bearing
    #    SKU like Business Basic is what creates the Outlook mailbox)
    sku_ids = [s for s in (body.license_sku_ids or []) if s] or ([body.license_sku_id] if body.license_sku_id else [])
    if user_id and sku_ids:
        try:
            resp = httpx.post(f"{_GRAPH}/users/{user_id}/assignLicense",
                              headers={"Authorization": f"Bearer {token}"},
                              json={"addLicenses": [{"skuId": s, "disabledPlans": []} for s in sku_ids],
                                    "removeLicenses": []}, timeout=30)
            if resp.is_success:
                steps["m365_license"].status = "ok"
                steps["m365_license"].detail = f"{len(sku_ids)} license{'s' if len(sku_ids) != 1 else ''} assigned - mailbox provisioning"
            else:
                raise RuntimeError(resp.text[:300])
        except Exception as e:
            steps["m365_license"].status = "failed"
            steps["m365_license"].detail = str(e)[:400]
    else:
        steps["m365_license"].status = "skipped"
        steps["m365_license"].detail = "" if user_id else "user creation failed"

    # 3) Reporting line into Entra -> Teams/Outlook org charts match Nexus
    if user_id and emp.manager_email:
        try:
            mgr = httpx.get(f"{_GRAPH}/users/{emp.manager_email}", headers={"Authorization": f"Bearer {token}"}, timeout=20)
            if mgr.is_success:
                resp = httpx.put(f"{_GRAPH}/users/{user_id}/manager/$ref",
                                 headers={"Authorization": f"Bearer {token}"},
                                 json={"@odata.id": f"{_GRAPH}/users/{mgr.json()['id']}"}, timeout=20)
                if resp.is_success:
                    steps["m365_manager"].status = "ok"
                    steps["m365_manager"].detail = f"Reports to {emp.manager_email}"
                else:
                    raise RuntimeError(resp.text[:300])
            else:
                raise RuntimeError(f"manager {emp.manager_email} not found in tenant")
        except Exception as e:
            steps["m365_manager"].status = "failed"
            steps["m365_manager"].detail = str(e)[:400]
    else:
        steps["m365_manager"].status = "skipped"

    # Their department's Microsoft team: department_teams.py adds them on its
    # next pass (Neil, 12/24/2026) - a new account takes a moment to reach Teams.
    db.commit()   # the steps so far are kept before a read that may fail
    try:
        team = department_teams.team_name_for(db, emp) if user_id else ""
        steps["m365_team"].status = "waiting" if team else "skipped"
        steps["m365_team"].detail = f"joins {team} within a few minutes" if team else ""
    except Exception as e:   # the run and the one-time password are still returned
        db.rollback()
        print(f"[provision] {eid}: department team not looked up: {type(e).__name__}: {str(e)[:200]}")
        steps["m365_team"].status = "failed"
        steps["m365_team"].detail = "Their department's team could not be looked up - they join on its next pass."

    # 4) Ignite - manual until tier/API access is confirmed
    steps["ignite"].status = "manual"
    steps["ignite"].detail = "Create the Ignite account per role template"

    # 6) The temporary password to their personal email, on its own, then
    #    Account Ready with the username (Neil, 12/24/2026, hr_setup_send.py).
    #    Held when the password did not go: its first step would be untrue.
    #    The password is still returned ONCE to whoever clicked, as a fallback.
    steps["password_email"].status = steps["welcome_email"].status = "skipped"
    if user_id and emp.personal_email and os.getenv("NEXUS_FROM_EMAIL"):
        import hr_setup_send
        db.commit()
        for step, send in (("password_email", lambda: hr_setup_send.send_password(db, emp, temp_password, user["email"])),
                           ("welcome_email", lambda: hr_setup_send.send_account(db, emp, user["email"]))):
            if step == "welcome_email" and steps["password_email"].status != "ok":
                steps[step].status, steps[step].detail = "failed", "Waiting: the password email did not go. Share the password yourself, then press Send Account Email."
                continue
            try:
                ok, detail = send()
            except Exception as e:
                db.rollback()
                ok, detail = False, type(e).__name__
            steps[step].status = "ok" if ok else "failed"
            steps[step].detail = f"Sent to {emp.personal_email}" if ok else detail

    statuses = {s.status for s in steps.values()}
    run.status = "failed" if failed else ("done" if "failed" not in statuses else "partial")
    run.finished_at = datetime.now(timezone.utc).isoformat()
    if emp.status == "onboarding" and user_id:
        emp.status = "active"
    db.commit()   # the run stands whatever the checklist does next
    try:
        import hr_checklists
        hr_checklists.refresh_person(db, eid, user["email"].lower())   # "provisioned" ticks now
        db.commit()
    except Exception as e:   # the nightly pass ticks it; the password must still reach whoever pressed
        db.rollback()
        print(f"[provision] {eid}: checklist not refreshed: {type(e).__name__}: {str(e)[:200]}")

    return {
        "runId": run.id, "status": run.status,
        "steps": [{"step": s.step, "status": s.status, "detail": s.detail}
                  for s in sorted(steps.values(), key=lambda x: x.ordinal)],
        "tempPassword": temp_password if user_id else None,
        "employee": _pay_view(_serialize(emp, db=db), user, db),
    }


class LinkM365In(BaseModel):
    work_email: Optional[str] = ""   # only for a record that has no work email yet


@router.get("/employees/{eid}/m365-account")
def m365_account(eid: str, work_email: str = "", user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """What Microsoft 365 holds for this person (Neil, 12/28/2026) - so their
    page offers Provision only when there is no account to make it fail, and
    Link when the account is already there. Reading only."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    import m365_link
    try:
        return m365_link.public(m365_link.account(db, emp, work_email=work_email), emp)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(424, f"Microsoft 365 did not answer. ({str(e)[:120]})")


@router.post("/employees/{eid}/link-m365")
def link_m365(eid: str, body: LinkM365In = None, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Join this record to the Microsoft 365 account at its work address. A
    person's own press, never automatic: the link starts the two-way contact
    sync, and the first pass runs here so the answer says what moved."""
    people_guard.refuse_acting(user, "Linking a Microsoft account")   # never through Act As (Neil, 12/29/2026)
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    import m365_link
    try:
        result = m365_link.link(db, emp, user["email"], (body.work_email if body else "") or "")
    except ValueError as e:
        raise HTTPException(409, str(e))
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        raise HTTPException(424, f"Microsoft 365 did not answer - nothing was linked. ({str(e)[:120]})")
    import hr_checklists
    hr_checklists.refresh_person(db, eid, user["email"].lower())
    db.commit()
    db.refresh(emp)
    out = _pay_view(_serialize(emp, db=db), user, db)
    out["m365Result"] = {**result, "writesEnabled": _entra_writes_enabled()}
    return out


@router.get("/employees/{eid}/provision/runs")
def provision_runs(eid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    _assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == eid).first(), hr_scope(user, db))
    runs = (db.query(HrProvisionRun).filter(HrProvisionRun.employee_id == eid)
            .order_by(HrProvisionRun.started_at.desc()).all())
    out = []
    for r in runs:
        steps = (db.query(HrProvisionStep).filter(HrProvisionStep.run_id == r.id)
                 .order_by(HrProvisionStep.ordinal).all())
        out.append({"id": r.id, "status": r.status, "startedBy": r.started_by,
                    "startedAt": r.started_at, "finishedAt": r.finished_at,
                    "steps": [{"step": s.step, "status": s.status, "detail": s.detail} for s in steps]})
    return out


NOT_A_PERSONS_ACCOUNT = ("The Microsoft 365 account this record is linked to is a shared mailbox, a room or the "
                         "account of someone who left - not a person's account, so nothing was sent to it.")


@router.post("/employees/{eid}/push-to-entra")
def push_to_entra(eid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Push this person's name / title / department / phone / office (and manager,
    best-effort) from Nexus back to their linked Entra account. The mirror of
    Sync-from-M365, for when Nexus is the source of a profile change."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    if not emp.m365_id:
        raise HTTPException(400, "This person has no linked M365 account to push to.")
    if not _entra_writes_enabled():
        raise HTTPException(403, _ENTRA_WRITES_OFF_MSG)
    # A Graph/token failure must surface as a clean error, not an unhandled 500 -
    # a raw 500 bypasses CORSMiddleware and the browser only sees "Failed to fetch".
    try:
        token = _graph_token()
        # Merge first, as the nightly push does (People review, 12/29/2026):
        # this sends the whole profile with Nexus winning, so a phone or title
        # changed in Microsoft 365 since the last pass comes into Nexus before
        # it, not pushed over. A merge that fails never stops the push.
        not_person = False
        try:
            import m365_profile_sync
            g = m365_profile_sync.fetch_user(token, emp.m365_id)
            # A shared mailbox or a room the directory sync named as not a
            # person (People review, 12/29/2026): no profile is written onto
            # it. Said only of an answer that carries the name fields.
            not_person = "givenName" in g and "surname" in g and _is_non_person(g)
            if not not_person:
                m365_profile_sync.sync_one(db, token, emp, g, True)
                db.commit()
        except Exception as e:
            db.rollback()
            print(f"[push-to-entra] contact merge skipped: {type(e).__name__}: {str(e)[:200]}")
        if not_person:
            raise HTTPException(409, NOT_A_PERSONS_ACCOUNT)
        left_out = []
        written = _graph_writeback(token, emp, db, left_out)
    except HTTPException:
        raise
    except Exception as e:
        msg = str(e)
        # Graph refuses profile writes to accounts holding privileged directory
        # roles (Global Admin etc.) - User.ReadWrite.All does not cover them, so
        # for those people this button can NEVER succeed. That is a fact about
        # the account, not a gateway fault: say so plainly. Also avoid 502 for
        # it - Cloudflare swaps an origin 502's body for its own error page, so
        # the browser toast degrades to a bare "API error 502" (Visesh, Sep 4).
        if "Authorization_RequestDenied" in msg or "Insufficient privileges" in msg:
            raise HTTPException(409, "Microsoft blocks apps from editing accounts that hold an "
                                     "Entra admin role, and this person holds one. Edit their "
                                     "profile in the Entra admin center, or remove the admin role "
                                     "and push again.")
        # 424 (failed dependency), not 502, for other Graph hiccups - same
        # Cloudflare body-swap reason; the detail text must reach the toast.
        raise HTTPException(424, f"Couldn't update Entra: {msg[:200]}")
    # Manager relationship is a separate Graph edge - best-effort, never blocks
    # the attribute push.
    try:
        manager = _graph_set_manager(token, emp)
    except Exception:
        manager = None
    out = {"written": written, "manager": manager}
    if left_out:
        import m365_profile_sync
        out["leftOut"], out["note"] = left_out, m365_profile_sync.ADMIN_LOCKED_NOTE
    return out


# ── Profile photos - public-read avatars bucket, WRITES ONLY via this endpoint
#    (no anon storage policies; the service key uploads on behalf of HR users)

_AVATAR_BUCKET = "avatars"
_IMAGE_TYPES = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif"}
_MAX_AVATAR_BYTES = 5 * 1024 * 1024


@router.post("/employees/{eid}/photo")
def upload_photo(eid: str, file: UploadFile = File(...),
                 user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    ext = _IMAGE_TYPES.get(file.content_type or "")
    if not ext:
        raise HTTPException(400, "Photo must be JPEG, PNG, WebP or GIF")
    data = file.file.read()
    if len(data) > _MAX_AVATAR_BYTES:
        raise HTTPException(400, "Photo must be under 5 MB")
    path = f"{eid}/{uuid.uuid4()}.{ext}"
    resp = httpx.post(
        f"{_SUPABASE_URL}/storage/v1/object/{_AVATAR_BUCKET}/{path}",
        headers={**_storage_headers(), "Content-Type": file.content_type,
                 "cache-control": "max-age=31536000"},
        content=data, timeout=60,
    )
    if not resp.is_success:
        raise HTTPException(424, f"Storage upload failed: {resp.text[:200]}")
    old = emp.photo_url or ""
    emp.photo_url = f"{_SUPABASE_URL}/storage/v1/object/public/{_AVATAR_BUCKET}/{path}"
    emp.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    import avatar_files   # the replaced photo leaves storage (11/02/2026)
    avatar_files.forget(db, old, emp.id)
    db.refresh(emp)
    return _pay_view(_serialize(emp, db=db), user, db)


# The M365 directory import is scoped to the company's own domains only. Guests
# (#EXT# accounts) and every other vanity/partner domain (e.g. Z#Incentives)
# stay out of HR entirely. (Neil, Jun 27)
# aaravconstruction.com added Jul 16 (Visesh) - their staff are part of Nexus.
# scmedicenter.com added Aug 12 (Visesh) - SC Medi Center staff are part of Nexus.
_COMPANY_DOMAINS = ("greensglobal.com", "greensstorage.com", "aaravconstruction.com",
                    "scmedicenter.com")


def _primary_addr(g: dict) -> str:
    """The address we key an employee off: prefer mail, fall back to the UPN."""
    return (g.get("mail") or g.get("userPrincipalName") or "").strip().lower()


def _in_company_domain(addr: str, extra=()) -> bool:
    addr = (addr or "").strip().lower()
    if not addr or "#ext#" in addr:        # guests carry #EXT# in the UPN
        return False
    return any(addr.endswith("@" + d) for d in (*_COMPANY_DOMAINS, *extra))


def _one_domain(value) -> str:
    """The domain a company's work emails are made on: 'greensstorage.com', whatever was typed."""
    first = _norm_domains(value or "").split(",")[0].strip()
    if first and not re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", first):
        raise HTTPException(400, "Enter the work email domain like greensstorage.com")
    return first


def _norm_domains(s: str) -> str:
    """Normalize a comma-separated domain list: lowercase, no @, no blanks/dupes."""
    out = []
    for part in (s or "").replace(";", ",").split(","):
        d = part.strip().lstrip("@").lower()
        if d and d not in out:
            out.append(d)
    return ",".join(out)


def _entity_domain_map(db: Session) -> dict:
    """email domain → HrEntity.id, from the domain tags in Company setup."""
    m = {}
    for ent in db.query(HrEntity).all():
        for d in (ent.domains or "").split(","):
            d = d.strip()
            if d:
                m[d] = ent.id
    return m


def _assign_company_by_domain(db: Session, ent: "HrEntity") -> int:  # imported lower down
    """Tag company-less employees whose work-email domain matches this entity's
    domain tags. Never overwrites a company already set on a profile."""
    doms = {d for d in (ent.domains or "").split(",") if d}
    if not doms:
        return 0
    n = 0
    rows = db.query(NexusEmployee).filter(
        (NexusEmployee.company == "") | (NexusEmployee.company.is_(None))).all()
    for e in rows:
        if (e.work_email or "").lower().split("@")[-1] in doms:
            e.company = ent.id
            n += 1
    return n


def _split_name(g: dict) -> tuple:
    """Best-effort first/last from Entra (givenName/surname, else displayName)."""
    first = (g.get("givenName") or "").strip()
    last  = (g.get("surname") or "").strip()
    if not first and not last:
        parts = (g.get("displayName") or "").strip().split()
        first = parts[0] if parts else _primary_addr(g).split("@")[0] or "Unknown"
        last  = " ".join(parts[1:]) if len(parts) > 1 else ""
    return first, last


# Words in a display name that mark an account as a non-person (shared/site
# mailbox, room or resource) even when it somehow has a first/last name.
_RESOURCE_HINTS = (
    "conference room", "meeting room", "boardroom", "mailbox", "reception",
    "front desk", "service account", "shared", " room",
)


def _is_non_person(g: dict) -> bool:
    """Keep real people, drop everything that isn't one. M365 returns departed
    staff (the '#Inactive' naming convention) and shared/site/room mailboxes
    alongside real users; none of those belong in the HR people list.

    Real people are provisioned with givenName + surname (see provision_employee);
    shared mailboxes and rooms are created in Exchange with only a displayName.
    So the absence of BOTH name parts is the reliable 'not a person' signal."""
    name  = (g.get("displayName") or "").strip().lower()
    first = (g.get("givenName") or "").strip()
    last  = (g.get("surname") or "").strip()
    if "#inactive" in name:                # departed-staff convention (Z #Inactive ...)
        return True
    if not first and not last:             # shared / site / room / resource mailbox
        return True
    if any(h in name for h in _RESOURCE_HINTS):
        return True
    return False


def _non_person_why(g: dict) -> str:
    """Which of _is_non_person's tests an account meets, in plain words for
    the directory sync's list ('' = it is a person's). The missing name is
    said first: that, not the "#Inactive" mark, is what tells a mailbox from
    someone who left."""
    name  = (g.get("displayName") or "").strip().lower()
    first = (g.get("givenName") or "").strip()
    last  = (g.get("surname") or "").strip()
    if not first and not last:
        return "no first or last name in Microsoft 365"
    hint = next((h for h in _RESOURCE_HINTS if h in name), "")
    if hint:
        return f"its name says {hint.strip()}"
    if "#inactive" in name:
        return 'its name is marked "#Inactive" in Microsoft 365'
    return ""


def _emp_is_non_person(e: NexusEmployee) -> bool:
    """Same test against a stored row (we only keep the marker in the name)."""
    return "#inactive" in f"{e.first_name} {e.last_name}".strip().lower()


def _graph_directory(token: str) -> list:
    """Every user object in the tenant, following @odata.nextLink paging. The
    caller filters down to company domains."""
    users, url = [], (
        f"{_GRAPH}/users?$select=id,displayName,givenName,surname,userPrincipalName,"
        "mail,jobTitle,department,mobilePhone,officeLocation,accountEnabled&$top=999"
    )
    while url:
        resp = httpx.get(url, headers={"Authorization": f"Bearer {token}"}, timeout=30)
        if not resp.is_success:
            raise HTTPException(424, f"Graph error: {resp.text[:200]}")
        data = resp.json()
        users.extend(data.get("value", []))
        url = data.get("@odata.nextLink")
    return users


@router.post("/employees/sync-m365")
def sync_m365(user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Pull the M365 directory into HR (see _pull_from_m365)."""
    _require_unrestricted(user, db)   # whole-tenant by nature
    return _pull_from_m365(db, user["email"])


def _pull_from_m365(db: Session, actor_email: str) -> dict:
    """Pull the M365 directory into HR. Only the company's own domains come in -
    _COMPANY_DOMAINS plus every domain tagged on a company in Company setup -
    guests and other partner domains are skipped, and so are non-people: departed
    staff (#Inactive convention) and shared/site/room mailboxes. People not in HR
    yet are created (tagged to the company owning their email domain); profiles
    already linked (matched by Entra id) have empty fields backfilled (never
    overwrites values already set in Nexus). Accounts deleted in Entra get their
    M365 link dropped.

    It lists; it does not link or delete (Neil, 12/29/2026). A profile with no
    link whose work email is a directory account is NOT linked here - a link is
    always a person's press on that person's page (rules/people.md) - and a
    linked row that is not a person is NOT removed. Both are named in the
    answer (`canLink`, `notPeople`) for someone to settle one at a time;
    `linked` and `removed` stay in it, always 0 and empty."""
    token = _graph_token()
    domain_map = _entity_domain_map(db)    # Company-setup domain tags
    extra_domains = tuple(domain_map)
    company = [g for g in _graph_directory(token) if _in_company_domain(_primary_addr(g), extra_domains)]
    # Every company account we saw (people or not) - used to detect truly-deleted
    # accounts. Real importable people are that set minus the non-people.
    seen_ids     = {(g.get("id") or "").lower() for g in company if g.get("id")}
    nonperson_ids = {(g.get("id") or "").lower() for g in company if _is_non_person(g)}
    # Someone who left, renamed "Z #Inactive ..." in Microsoft: a person all
    # the same - their People record is never deleted for it (12/24/2026).
    left_ids = {(g.get("id") or "").lower() for g in company if "#inactive" in (g.get("displayName") or "").lower()
                and not _is_non_person({**g, "displayName": ""})}
    directory    = [g for g in company if not _is_non_person(g)]

    # Index existing rows so a directory user matches by Entra id or work email.
    existing = db.query(NexusEmployee).all()
    by_m365  = {e.m365_id.lower(): e for e in existing if e.m365_id}
    by_email = {e.work_email.lower(): e for e in existing if e.work_email}
    # For the list of who can be linked: the rows at each address, and the
    # accounts at each address (non-people too) - two of either is not one
    # person's account to link (m365_link.account's own rules).
    import m365_link
    at_addr, accounts_at = {}, {}
    for e in existing:
        if e.work_email:
            at_addr.setdefault(e.work_email.lower(), []).append(e)
    for g in company:
        accounts_at[_primary_addr(g)] = accounts_at.get(_primary_addr(g), 0) + 1
    can_link = {}
    # Identities intentionally removed from Nexus - the sync must NOT resurrect them
    # from Entra even though their Microsoft account still exists.
    _tomb = db.query(HrRemovedIdentity).all()
    tomb_ids    = {t.m365_id.lower() for t in _tomb if t.m365_id}
    tomb_emails = {t.work_email.lower() for t in _tomb if t.work_email}

    now = datetime.now(timezone.utc).isoformat()
    # Compute the next code once and increment locally - _next_code re-reads the
    # DB and uncommitted rows aren't flushed, so calling it per-create repeats.
    next_num = int(_next_code(db).split("-")[1])

    created = linked = updated = 0
    for g in directory:
        gid  = (g.get("id") or "").lower()
        addr = _primary_addr(g)
        if gid in tomb_ids or (addr and addr in tomb_emails):
            continue   # removed from Nexus on purpose - don't re-create or re-link
        emp = by_m365.get(gid) or by_email.get(addr)
        if emp and not emp.m365_id:
            # Found by its address only: never linked here, and nothing on the
            # record is touched - the link starts the contact sync, so it is a
            # person's press (Neil, 12/29/2026). Named when Link would take it:
            # current staff, one record and one account at the address.
            here = [e for e in at_addr.get(addr, ()) if (e.status or "") != "offboarded"]
            if (gid and len(here) == 1 and not here[0].m365_id and m365_link.staff(here[0])
                    and accounts_at.get(addr, 0) == 1):
                can_link[here[0].id] = here[0]
            continue
        if emp and emp.status != "offboarded" and _emp_is_non_person(emp):
            continue   # named below as not a person: nothing on it changes either
        if emp:
            changed = False
            if not emp.work_email and addr:
                emp.work_email = addr; changed = True
                adopt_pending_pay(db, emp, actor_email)
            for local, remote in (("phone", "mobilePhone"), ("job_title", "jobTitle"),
                                  ("location", "officeLocation"), ("department", "department")):
                if not getattr(emp, local) and (g.get(remote) or "").strip():
                    setattr(emp, local, standard_phone(g[remote], emp.country or g.get("country") or "")
                            if local == "phone" else g[remote].strip()); changed = True
            # Entra owns this one, so it tracks rather than backfills: it is the
            # name Teams/Outlook show, and a stale copy makes Nexus look like it
            # means a different person.
            entra_name = (g.get("displayName") or "").strip()
            if entra_name and emp.display_name != entra_name:
                emp.display_name = entra_name; changed = True
            if not emp.company and domain_map.get(addr.split("@")[-1]):
                emp.company = domain_map[addr.split("@")[-1]]; changed = True
            if changed:
                emp.updated_at = now; updated += 1
        else:
            first, last = _split_name(g)
            emp = NexusEmployee(
                id=str(uuid.uuid4()),
                employee_code=f"GG-{next_num:03d}",
                first_name=first, last_name=last,
                display_name=(g.get("displayName") or "").strip(),
                work_email=addr,
                job_title=(g.get("jobTitle") or "").strip(),
                department=(g.get("department") or "").strip(),
                phone=standard_phone(g.get("mobilePhone") or "", g.get("country") or ""),
                location=(g.get("officeLocation") or "").strip(),
                company=domain_map.get(addr.split("@")[-1], ""),
                status="active" if g.get("accountEnabled", True) else "inactive",
                m365_id=g.get("id") or "",
                created_by=actor_email, created_at=now, updated_at=now,
            )
            db.add(emp)
            if gid:
                by_m365[gid] = emp
            if addr:
                by_email[addr] = emp
            next_num += 1; created += 1

    # Look over existing rows. Only ever M365-sourced rows (have an m365_id)
    # so manually-added people are never disturbed:
    #   • non-people that slipped in on an earlier sync (shared mailboxes, rooms,
    #     rows imported as "#Inactive ...") are NAMED for someone to remove,
    #     never deleted here (Neil, 12/29/2026) and nothing on them changes -
    #     and never someone who left through Offboard, whatever Microsoft
    #     calls their account now;
    #   • people whose Entra account is gone get their stale M365 link dropped so
    #     the profile stops claiming M365 ✓ and can be re-provisioned.
    removed, unlinked, not_people = [], [], []
    by_gid = {(g.get("id") or "").lower(): g for g in company if g.get("id")}
    for e in existing:
        if not e.m365_id:
            continue
        name = f"{e.first_name} {e.last_name}".strip()
        gid = e.m365_id.lower()
        if (e.status != "offboarded" and (gid in nonperson_ids - left_ids or _emp_is_non_person(e))):
            why = _non_person_why(by_gid.get(gid) or {}) if gid in nonperson_ids - left_ids else ""
            not_people.append({"id": e.id, "name": name, "workEmail": e.work_email or "",
                               "why": why or 'its name is marked "#Inactive"'})
            continue
        if gid not in seen_ids and _in_company_domain(e.work_email, extra_domains):
            e.m365_id = ""; e.updated_at = now
            unlinked.append(name)

    db.commit()
    by_name = lambda x: (x["name"].lower(), x["id"])  # noqa: E731
    return {"created": created, "linked": linked, "updated": updated,
            "removed": removed, "unlinked": unlinked, "checked": len(directory),
            "canLink": sorted(({"id": e.id, "name": f"{e.first_name} {e.last_name}".strip(),
                                "workEmail": e.work_email or ""} for e in can_link.values()), key=by_name),
            "notPeople": sorted(not_people, key=by_name)}


# ── Two-way M365 sync (one button: pull directory, then push every profile) ──

# No trailing period: the screen adds its own after "Failed: ...".
SYNC_STOPPED = "The sync stopped before it finished - start it again"


def _sync_run_stopped(r) -> bool:
    """A run still marked pull / push long after it began: whatever carried
    it is gone (a deploy restarts the worker) and nothing will finish it. The
    row has no heartbeat, so it is the age the start route already treats as
    a crashed run - 30 minutes from its start."""
    if r.phase not in ("pull", "push"):
        return False
    try:
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(r.started_at)).total_seconds()
    except Exception:
        return False
    return age >= 1800


def _serialize_sync_run(r) -> dict:
    out = {"id": r.id, "phase": r.phase, "startedBy": r.started_by,
           "startedAt": r.started_at, "finishedAt": r.finished_at,
           "total": r.total, "done": r.done, "pushedOk": r.pushed_ok,
           "pushFailed": r.push_failed,
           "pull": json.loads(r.pull_summary) if r.pull_summary else None,
           "errors": json.loads(r.errors) if r.errors else []}
    # Said as failed, never "Updating 40 of 180" forever (People review,
    # 12/29/2026). Read only: the row is left for the next run to supersede.
    if _sync_run_stopped(r):
        out["phase"] = "failed"
        out["errors"] = [{"email": "(sync)", "error": SYNC_STOPPED}, *out["errors"]]
    return out


def _two_way_sync_task(run_id: str, actor_email: str):
    """Background body of the two-way sync. Own DB session (the request's is
    gone by the time this runs); commits progress every few people so the
    status endpoint always has something fresh to report. Sync function on
    purpose - FastAPI runs it in the threadpool, so blocking Graph calls are
    fine here (never on the event loop)."""
    from database import SessionLocal
    from models import M365SyncRun
    db = SessionLocal()
    try:
        run = db.query(M365SyncRun).filter(M365SyncRun.id == run_id).first()
        if not run:
            return
        now = lambda: datetime.now(timezone.utc).isoformat()  # noqa: E731
        try:
            pull = _pull_from_m365(db, actor_email)
        except Exception as e:
            # Back to a clean session first (People review, 12/29/2026): a pull
            # that dies mid-flush leaves it unusable, the "failed" write below
            # raises too, and the run reads as running for good.
            db.rollback()
            run.phase = "failed"
            run.errors = json.dumps([{"email": "(pull phase)", "error": str(e)[:200]}])
            run.finished_at = now()
            db.commit()
            return
        run.pull_summary = json.dumps(pull)
        if not _entra_writes_enabled():
            # Pull done, push refused: the run still reports so the UI shows
            # exactly why nothing reached Entra from this environment.
            run.phase, run.total, run.done = "done", 0, 0
            run.errors = json.dumps([{"email": "(push phase)", "error": _ENTRA_WRITES_OFF_MSG}])
            run.finished_at = now()
            db.commit()
            return
        db.commit()
        # Merge first, as the nightly push does (People review, 12/29/2026):
        # the push below sends every profile with Nexus winning, so a change
        # made in Microsoft 365 since the last 15-minute pass must come into
        # Nexus before it, not be pushed over. A merge that fails never stops
        # the push.
        try:
            import m365_profile_sync
            m365_profile_sync.sync_all()
        except Exception as e:
            print(f"[m365-two-way] contact merge skipped: {type(e).__name__}: {e}")
        # Nobody who left, as the nightly push (a leaver keeps "Z #Inactive ...").
        # And nobody the pull just named as not a person (People review,
        # 12/29/2026): the pull keeps those rows for someone to settle, so
        # the push must not write a profile onto a shared mailbox or a room.
        not_people = {p.get("id") for p in (pull.get("notPeople") or [])}
        emps = [e for e in db.query(NexusEmployee).filter(NexusEmployee.m365_id != "").all()
                if not _emp_is_non_person(e) and (e.status or "") != "offboarded" and e.id not in not_people]
        run.phase, run.total = "push", len(emps)
        db.commit()
        token = _graph_token()
        errors = []
        for i, emp in enumerate(emps):
            try:
                _graph_writeback(token, emp, db)
                # False = they have a manager and Microsoft 365 did not take it
                # (not found there, or the write was refused): not a clean push.
                if _graph_set_manager(token, emp) is False:
                    raise RuntimeError(f"The profile was sent, but their manager ({emp.manager_email}) "
                                       "could not be set in Microsoft 365")
                run.pushed_ok += 1
            except Exception as e:
                run.push_failed += 1
                if len(errors) < 40:
                    errors.append({"email": emp.work_email or emp.id, "error": str(e)[:160]})
            run.done = i + 1
            if run.done % 5 == 0:
                run.errors = json.dumps(errors)
                db.commit()
            time.sleep(0.12)   # throttle-polite pacing for Graph
        run.errors = json.dumps(errors)
        run.phase, run.finished_at = "done", now()
        db.commit()
    except Exception as e:
        # Anything else that stops the run (the sign-in for the push, a lost
        # connection) is said too, not left reading as running.
        try:
            db.rollback()
            run = db.query(M365SyncRun).filter(M365SyncRun.id == run_id).first()
            if run and run.phase in ("pull", "push"):
                run.errors = json.dumps([{"email": f"({run.phase} phase)", "error": str(e)[:200]}])
                run.phase, run.finished_at = "failed", datetime.now(timezone.utc).isoformat()
                db.commit()
        except Exception as e2:
            print(f"[m365-two-way] run {run_id} could not be marked failed: {type(e2).__name__}: {e2}")
        raise
    finally:
        db.close()


@router.post("/employees/sync-m365-two-way")
def sync_m365_two_way(background_tasks: BackgroundTasks,
                      user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Start a full two-way sync: pull the directory (add / backfill and list,
    exactly the single-direction sync), then push EVERY linked profile back to Entra -
    titles level-stripped, Nexus values winning wherever Nexus has one. Returns
    immediately; poll .../status for progress. One run at a time."""
    from models import M365SyncRun
    _require_unrestricted(user, db)   # whole-tenant by nature
    latest = db.query(M365SyncRun).order_by(M365SyncRun.started_at.desc()).first()
    if latest and latest.phase in ("pull", "push"):
        try:
            age = (datetime.now(timezone.utc)
                   - datetime.fromisoformat(latest.started_at)).total_seconds()
        except Exception:
            age = 0
        if age < 1800:   # a genuinely-running sync; older = crashed run, allow restart
            raise HTTPException(409, "A sync is already running - watch its progress instead.")
    run = M365SyncRun(id=str(uuid.uuid4()), started_by=user["email"],
                      started_at=datetime.now(timezone.utc).isoformat())
    db.add(run)
    db.commit()
    background_tasks.add_task(_two_way_sync_task, run.id, user["email"])
    return {"started": run.id}


@router.get("/employees/sync-m365-two-way/status")
def sync_m365_two_way_status(user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    from models import M365SyncRun
    _require_unrestricted(user, db)   # the run summary spans every company
    run = db.query(M365SyncRun).order_by(M365SyncRun.started_at.desc()).first()
    return _serialize_sync_run(run) if run else {"phase": "none"}


@router.post("/employees/sync-photos")
def sync_photos(user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Bring in every linked person's new or changed Entra profile photo and
    point their profile at it. Only touches M365-linked rows (need a Graph id)
    of people who have not left; accounts with no photo in Entra are left
    as-is. Graph returns the largest available render at
    /users/{id}/photo/$value (404 = no photo set)."""
    _require_unrestricted(user, db)   # whole-tenant by nature
    token = _graph_token()
    # The 15-minute pass's own path (People review, 12/29/2026): only a new or
    # changed Microsoft photo is copied, a photo uploaded in Nexus since stays,
    # and the file a copy replaces leaves storage. This button used to copy
    # every photo again - over a Nexus upload, each old file left in the
    # bucket - and for people who had left.
    import m365_profile_sync
    pairs = [(e, e.m365_id) for e in db.query(NexusEmployee).filter(NexusEmployee.m365_id != "").all()
             if (e.status or "") != "offboarded"]
    try:
        tags = m365_profile_sync._photo_tags(token, pairs)
    except Exception as e:
        raise HTTPException(424, f"Microsoft 365 did not answer: {str(e)[:160]}")
    updated = 0
    for _ in range(len(pairs) // m365_profile_sync.PHOTOS_PER_PASS + 1):   # it copies a few at a time
        done = m365_profile_sync.sync_photos(db, token, pairs)
        updated += done
        if not done:
            break

    def _waiting(emp, gid) -> bool:      # has a Microsoft photo that Nexus still does not show
        tag = tags.get(gid)
        return bool(tag) and not ((emp.photo_url or "").strip() and m365_profile_sync._state(emp).get("photo") == tag)
    failed = [f"{e.first_name} {e.last_name}".strip() for e, gid in pairs if _waiting(e, gid)]
    return {"updated": updated, "noPhoto": sum(1 for _, gid in pairs if not tags.get(gid)),
            "failed": failed, "checked": len(pairs)}


def pull_entra_photo(emp, token: str, m365_id: str = "") -> str:
    """Copy one person's Entra photo (`m365_id`, else their linked account) into the avatars bucket and point
    their record at it. Returns "updated" | "no_photo" | "failed"; the caller
    commits. Shared by the HR Sync Photos button above and the 15-minute M365
    contact sync (m365_profile_sync.sync_photos), which brings in new and
    changed pictures without an admin pressing anything."""
    headers = {"Authorization": f"Bearer {token}"}
    try:
        r = httpx.get(f"{_GRAPH}/users/{m365_id or emp.m365_id}/photo/$value", headers=headers, timeout=30)
    except Exception:   # noqa: BLE001
        return "failed"
    if r.status_code == 404:        # ImageNotFound - person has no Entra photo
        return "no_photo"
    if not r.is_success:
        return "failed"
    data = r.content
    if not data or len(data) > _MAX_AVATAR_BYTES:
        return "failed"
    ctype = (r.headers.get("content-type") or "image/jpeg").split(";")[0].strip()
    ext = _IMAGE_TYPES.get(ctype, "jpg")
    path = f"{emp.id}/{uuid.uuid4()}.{ext}"
    try:
        up = httpx.post(
            f"{_SUPABASE_URL}/storage/v1/object/{_AVATAR_BUCKET}/{path}",
            headers={**_storage_headers(), "Content-Type": ctype, "cache-control": "max-age=31536000"},
            content=data, timeout=60,
        )
    except Exception:   # noqa: BLE001 - storage unreachable / not configured
        return "failed"
    if not up.is_success:
        return "failed"
    emp.photo_url = f"{_SUPABASE_URL}/storage/v1/object/public/{_AVATAR_BUCKET}/{path}"
    emp.updated_at = datetime.now(timezone.utc).isoformat()
    return "updated"


# ── Welcome email - branded, warm, role-aware (not the old two-liner) ────────

@router.post("/employees/{eid}/welcome-email")
def resend_welcome(eid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Send Account Email: the username and how to sign in (hr_setup_email.account_ready)."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    if not emp.work_email:
        raise HTTPException(400, "Employee has no work email yet - provision first")
    if not emp.personal_email:
        raise HTTPException(400, "Employee has no personal email on file")
    import hr_setup_send
    ok, detail = hr_setup_send.send_account(db, emp, user["email"])
    if not ok and detail == hr_setup_send.NO_MANAGER:
        raise HTTPException(400, detail)
    if not ok:
        raise HTTPException(424, f"Send failed: {detail}")
    return {"ok": True, "sentTo": emp.personal_email}


# ---------------------------------------------------------------------------
# HR Section A - Companies/Entities + Work Sites (structural foundation)
# ---------------------------------------------------------------------------
from models import HrEntity, HrWorkSite, HrCompanyWorkSite, HrDepartment, NexusSetting, HrCompanyHoliday, HrHolidayPolicy


class EntityIn(BaseModel):
    name:               str
    legal_name:         Optional[str] = ""
    country:            Optional[str] = ""
    region:             Optional[str] = ""   # US state (CA, TX) - picks the hiring documents for the place
    tax_id:             Optional[str] = ""
    registered_address: Optional[str] = ""   # legacy - the form now writes physical_address instead
    physical_address:   Optional[str] = ""
    mailing_address:    Optional[str] = ""
    signatory:          Optional[str] = ""
    logo_url:           Optional[str] = ""
    website:            Optional[str] = ""
    main_phone:         Optional[str] = ""
    main_phone_type:    Optional[str] = "phone"   # "phone" is the only one the UI offers now; "fax"/"telephone" only exist on rows from before Sep 22
    facebook_url:       Optional[str] = ""
    linkedin_url:       Optional[str] = ""
    twitter_url:        Optional[str] = ""
    instagram_url:      Optional[str] = ""
    notes:              Optional[str] = ""
    domains:            Optional[str] = ""   # comma-separated email domains
    work_email_domain:  Optional[str] = ""   # the one new work emails are made on
    manager_email:      Optional[str] = ""   # legacy mirror - kept for callers still reading the single field
    manager_emails:     Optional[list] = None   # company manager(s) (Nexus people or external users, Sep 29) - source of truth
    hr_contact_email:   Optional[str] = ""      # signs + finalizes timesheets (timesheet_review.py)
    it_contact_email:   Optional[str] = ""      # named in the new-hire welcome email (11/04/2026)
    signatory_email:    Optional[str] = ""      # the authorized signatory as a Nexus person (HR packets, Oct 14)
    invoice_recipients: Optional[list] = None   # who gets a contractor's approved invoice by email (Oct 21)


class EntityUpdate(BaseModel):
    name:               Optional[str] = None
    legal_name:         Optional[str] = None
    country:            Optional[str] = None
    region:             Optional[str] = None
    tax_id:             Optional[str] = None
    registered_address: Optional[str] = None
    physical_address:   Optional[str] = None
    mailing_address:    Optional[str] = None
    signatory:          Optional[str] = None
    logo_url:           Optional[str] = None
    website:            Optional[str] = None
    main_phone:         Optional[str] = None
    main_phone_type:    Optional[str] = None
    facebook_url:       Optional[str] = None
    linkedin_url:       Optional[str] = None
    twitter_url:        Optional[str] = None
    instagram_url:      Optional[str] = None
    signature_template: Optional[str] = None
    signature_color:    Optional[str] = None
    notes:              Optional[str] = None
    domains:            Optional[str] = None
    work_email_domain:  Optional[str] = None
    manager_email:      Optional[str] = None
    manager_emails:     Optional[list] = None
    hr_contact_email:   Optional[str] = None
    it_contact_email:   Optional[str] = None
    signatory_email:    Optional[str] = None
    invoice_recipients: Optional[list] = None


def _norm_emails(emails) -> list:
    """Free emails (no Nexus login needed): trimmed, lowercased, must carry an
    @, no repeats, order kept."""
    out = []
    for e in emails or []:
        e = str(e or "").strip().lower()
        if "@" in e and e not in out:
            out.append(e)
    return out


def _check_signatory_email(db: Session, email: str) -> str:
    """The Authorized Signatory is picked from Nexus People - a person who can
    sign in Nexus, never a free email."""
    e = (email or "").strip().lower()
    if e and not db.query(NexusEmployee).filter(NexusEmployee.work_email == e,
                                                 NexusEmployee.status.in_(("active", "onboarding"))).first():
        raise HTTPException(400, "The Authorized Signatory must be an active person in Nexus People.")
    return e


def _check_hr_contacts(db: Session, value: str, held: str = "") -> str:
    """The HR contact: one email or a comma list (hr_access.hr_contacts), each
    NEW one an active person in Nexus People - never a free email. Ones the
    company already holds (`held`) are not re-judged, so a save never fails
    on a contact set before this check."""
    emails = [e.strip().lower() for e in (value or "").split(",") if e.strip()]
    kept = {e.strip().lower() for e in (held or "").split(",") if e.strip()}
    for e in [x for x in emails if x not in kept]:
        if not (db.query(NexusEmployee.id)
                  .filter(func.lower(NexusEmployee.work_email) == e,
                          NexusEmployee.status.in_(("active", "onboarding"))).first()):
            raise HTTPException(400, f"The HR Contact must be an active person in Nexus People - {e} is not.")
    return ", ".join(dict.fromkeys(emails))


# Holding either of these makes a person HR for the company (hr_access) or its
# signer: reading confidential HR tickets, final approvals, HR Only fields,
# finalizing probation. A People editor grant alone must not hand that to
# anyone - themselves included (People review, Neil 11/11/2026: "fix what you
# think"). Only wide HR (an Administrator / Super Administrator, or Full
# People) inside their reach changes them; the form may send its copy back.
_HR_POWER_FIELDS = {"hr_contact_email": "HR Contact", "signatory_email": "Authorized Signatory"}


def _guard_hr_power_fields(db: Session, user: dict, row, fields: dict) -> None:
    import hr_access
    if hr_access.wide_hr(db, user):
        return
    for key, label in _HR_POWER_FIELDS.items():
        new = fields.get(key)
        if new is None:
            continue
        norm = lambda v: sorted(e.strip().lower() for e in (v or "").split(",") if e.strip())  # noqa: E731
        if norm(new) != norm(getattr(row, key, "") if row is not None else ""):
            raise HTTPException(403, f"Only an Administrator or a Full People grant can set the {label}.")


def _norm_manager_emails(manager_email, manager_emails) -> tuple:
    """Normalize whichever of manager_email/manager_emails a caller sent into
    (mirror_email, emails_list) - manager_emails (the list) wins when both are
    present, same primary-mirror shape as Task.assignee_email/assignee_emails."""
    if manager_emails is not None:
        emails = [e.strip().lower() for e in manager_emails if isinstance(e, str) and e.strip()]
        return (emails[0] if emails else ""), emails
    single = (manager_email or "").strip().lower()
    return single, ([single] if single else [])


def _norm_region(value) -> str:
    """A state code (CA, TX) - letters only, uppercase."""
    return re.sub(r"[^A-Za-z]", "", str(value or "")).upper()[:3]


def _serialize_entity(e: HrEntity) -> dict:
    return {
        "id": e.id, "name": e.name, "legalName": e.legal_name, "country": e.country, "region": e.region or "",
        "taxId": e.tax_id, "registeredAddress": e.registered_address, "signatory": e.signatory,
        # physicalAddress falls back to the legacy registered_address field for a
        # row that predates the physical/mailing split - the one-shot startup
        # backfill already copies it across, this just covers a row written
        # between deploy and that backfill running.
        "physicalAddress": e.physical_address or e.registered_address or "",
        "mailingAddress": e.mailing_address or "",
        "logoUrl": e.logo_url, "website": e.website or "", "mainPhone": e.main_phone or "",
        "mainPhoneType": e.main_phone_type or "phone",
        "facebookUrl": e.facebook_url or "", "linkedinUrl": e.linkedin_url or "",
        "twitterUrl": e.twitter_url or "", "instagramUrl": e.instagram_url or "",
        "signatureTemplate": e.signature_template or "classic",
        "signatureColor": e.signature_color or "",
        "notes": e.notes, "domains": e.domains or "", "workEmailDomain": e.work_email_domain or "",
        "managerEmail": e.manager_email or "",
        "managerEmails": e.manager_emails or ([e.manager_email] if e.manager_email else []),
        "hrContactEmail": e.hr_contact_email or "",
        "itContactEmail": e.it_contact_email or "",
        "signatoryEmail": getattr(e, "signatory_email", "") or "",
        "invoiceRecipients": e.invoice_recipients or [],
        "createdAt": e.created_at, "updatedAt": e.updated_at,
    }


@router.get("/entities")
def list_entities(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    scope = hr_scope(user, db)
    q = db.query(HrEntity)
    if is_team_scope(scope):
        # Their team's companies, for the names on the cards - nothing else.
        ids = {c for (c,) in _scoped(db.query(NexusEmployee.company), scope).all() if c}
        q = q.filter(HrEntity.id.in_(sorted(ids)))
    elif scope is not None:
        q = q.filter(HrEntity.id.in_(scope))
    rows = q.order_by(HrEntity.name).all()
    return [_serialize_entity(e) for e in rows]


@router.post("/entities")
def create_entity(body: EntityIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    _require_unrestricted(user, db)
    _guard_hr_power_fields(db, user, None, {"hr_contact_email": body.hr_contact_email,
                                            "signatory_email": body.signatory_email})
    if not body.name.strip():
        raise HTTPException(400, "name is required")
    now = datetime.now(timezone.utc).isoformat()
    mgr_email, mgr_emails = _norm_manager_emails(body.manager_email, body.manager_emails)
    row = HrEntity(
        id=str(uuid.uuid4()), name=body.name.strip(), legal_name=(body.legal_name or "").strip(),
        country=(body.country or "").strip(), tax_id=(body.tax_id or "").strip(),
        region=_norm_region(body.region),
        registered_address=(body.registered_address or "").strip(),
        physical_address=(body.physical_address or "").strip(), mailing_address=(body.mailing_address or "").strip(),
        signatory=(body.signatory or "").strip(),
        logo_url=(body.logo_url or "").strip(), website=(body.website or "").strip(),
        main_phone=standard_phone(body.main_phone or "", body.country or ""),
        main_phone_type=(body.main_phone_type or "phone").strip() or "phone",
        facebook_url=(body.facebook_url or "").strip(), linkedin_url=(body.linkedin_url or "").strip(),
        twitter_url=(body.twitter_url or "").strip(), instagram_url=(body.instagram_url or "").strip(),
        notes=body.notes or "",
        domains=_norm_domains(body.domains or ""), work_email_domain=_one_domain(body.work_email_domain),
        manager_email=mgr_email, manager_emails=mgr_emails,
        hr_contact_email=_check_hr_contacts(db, body.hr_contact_email or ""),
        it_contact_email=(body.it_contact_email or "").strip().lower(),
        signatory_email=_check_signatory_email(db, body.signatory_email or ""),
        invoice_recipients=_norm_emails(body.invoice_recipients),
        created_by=user["email"], created_at=now, updated_at=now,
    )
    db.add(row)
    _assign_company_by_domain(db, row)
    db.commit(); db.refresh(row)
    return _serialize_entity(row)


@router.patch("/entities/{entity_id}")
def update_entity(entity_id: str, body: EntityUpdate, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    row = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if not row:
        raise HTTPException(404, "Entity not found")
    scope = hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Entity not found")
    # Email domains drive _assign_company_by_domain, which re-tags every UNTAGGED
    # (company=='') employee on that domain into this company - a re-tag escape
    # that would pull people the scoped admin must not see into their scope. Only
    # a company-wide admin may touch domains, and only their edits run the
    # domain-based auto-assignment. The form may send its copy back: only a
    # CHANGE is refused (11/02/2026), and the unchanged value is not re-saved.
    if scope is not None and body.domains is not None:
        if set(_norm_domains(body.domains).split(",")) - {""} != set(_norm_domains(row.domains or "").split(",")) - {""}:
            raise HTTPException(403, "Only a company-wide admin can change a company's email domains")
        body.domains = None
    if body.name is not None and not body.name.strip():
        raise HTTPException(400, "name cannot be empty")
    if body.signature_template is not None:
        from routers.myhr import SIGNATURE_TEMPLATES
        if body.signature_template not in SIGNATURE_TEMPLATES:
            raise HTTPException(400, "Unknown signature template")
    if body.signature_color is not None:
        import email_theme
        color = body.signature_color.strip()
        if color and not email_theme.normalize_hex(color):
            raise HTTPException(400, "Signature color must be a hex color such as #1f8a4d")
        body.signature_color = email_theme.normalize_hex(color) or ""
    fields = body.model_dump(exclude_unset=True)
    _guard_hr_power_fields(db, user, row, fields)
    # manager_emails (the list) is the source of truth whenever the request sends
    # it - skip the plain manager_email key entirely so processing order can't
    # make a stale single value win over it (matches _norm_manager_emails).
    has_manager_emails = "manager_emails" in fields and fields["manager_emails"] is not None
    for key, value in fields.items():
        if value is None or (key == "manager_email" and has_manager_emails):
            continue
        if key == "domains":
            value = _norm_domains(value)
        elif key == "work_email_domain":
            value = _one_domain(value)
        elif key == "hr_contact_email":
            value = _check_hr_contacts(db, value, row.hr_contact_email or "")
        elif key in ("manager_email", "it_contact_email"):
            value = value.strip().lower()
        elif key == "signatory_email":
            value = _check_signatory_email(db, value)
        elif key == "invoice_recipients":
            value = _norm_emails(value)
        elif key == "region":
            value = _norm_region(value)
        elif key == "manager_emails":
            mgr_email, value = _norm_manager_emails(None, value)
            row.manager_email = mgr_email
        elif key == "main_phone":
            value = standard_phone(value, fields.get("country") or row.country or "")
        setattr(row, {"legal_name": "legal_name", "tax_id": "tax_id", "registered_address": "registered_address"}.get(key, key),
                value.strip() if isinstance(value, str) and key != "notes" else value)
    row.updated_at = datetime.now(timezone.utc).isoformat()
    if scope is None:
        _assign_company_by_domain(db, row)
    db.commit(); db.refresh(row)
    return _serialize_entity(row)


def _count_phrase(n: int, one: str, many: str, binned: int = 0, binned_word: str = "") -> str:
    text = f"{n} {one if n == 1 else many}"
    return f"{text} ({binned} {binned_word})" if binned else text


def _join_phrases(parts: list) -> str:
    return parts[0] if len(parts) == 1 else ", ".join(parts[:-1]) + " and " + parts[-1]


def _entity_references(db: Session, entity_id: str) -> list:
    """What still points at a company, as phrases for the 409 ("12 employees").

    Nothing here has a foreign key, so a deleted company leaves every one of
    these holding an id that resolves to nothing - and the company walls
    (auth.company_scope) then show those people and records to nobody.

    Removed people, trashed tasks and deleted tickets are counted as well
    (include_deleted): each can be restored, and would come back pointing at a
    company that is gone. The message calls them out because the person
    deleting the company cannot see them in the normal lists."""
    from models import (Document, ExternalLink, HrChecklist, HrLifeEvent, HrSignRequest,
                        HrSignTemplate, Item, NexusAccessScope, NexusGroup, Requisition, Task,
                        TaskTicket)

    def _n(model, column):
        return db.query(model).filter(column == entity_id).count()

    def _soft(model, column):
        q = db.query(model).execution_options(include_deleted=True).filter(column == entity_id)
        return q.count(), q.filter(model.deleted_at != "", model.deleted_at.isnot(None)).count()

    # A link lists the companies it is shown to and [] means every company, so
    # dropping the id from a one-company link would show it to everyone.
    links = sum(1 for (ids,) in db.query(ExternalLink.companies).all()
                if isinstance(ids, list) and entity_id in ids)
    # 'entity' scope rows are what confine a person to this company. They block
    # instead of going with it: a person left with no scope rows reads as
    # unrestricted (auth.hr_scope).
    scopes = (db.query(NexusAccessScope)
              .filter(NexusAccessScope.scope_type == "entity",
                      NexusAccessScope.scope_id == entity_id).count())
    parts = []
    for (count, binned), one, many, binned_word in (
        (_soft(NexusEmployee, NexusEmployee.company), "employee", "employees", "removed, still restorable"),
        ((_n(HrCandidate, HrCandidate.company), 0), "candidate", "candidates", ""),
        ((_n(HrDepartment, HrDepartment.company_id), 0), "department", "departments", ""),
        ((_n(NexusGroup, NexusGroup.company_id), 0), "role or group", "roles or groups", ""),
        ((scopes, 0), "access scope", "access scopes", ""),
        ((_n(Item, Item.company_id), 0), "inventory item", "inventory items", ""),
        (_soft(Task, Task.company_id), "task", "tasks", "in the trash"),
        (_soft(TaskTicket, TaskTicket.company_id), "ticket", "tickets", "deleted, still restorable"),
        ((_n(Requisition, Requisition.company_id), 0), "requisition", "requisitions", ""),
        ((_n(Document, Document.entity_id), 0), "document", "documents", ""),
        ((_n(HrSignTemplate, HrSignTemplate.entity_id), 0), "signing template", "signing templates", ""),
        ((_n(HrSignRequest, HrSignRequest.entity_id), 0), "signing envelope", "signing envelopes", ""),
        ((_n(HrLifeEvent, HrLifeEvent.entity_id), 0), "HR life event", "HR life events", ""),
        ((_n(HrChecklist, HrChecklist.company), 0), "checklist", "checklists", ""),
        ((links, 0), "app link", "app links", ""),
    ):
        if count:
            parts.append(_count_phrase(count, one, many, binned, binned_word))
    return parts


@router.delete("/entities/{entity_id}")
def delete_entity(entity_id: str, user: dict = Depends(require_hr_delete), db: Session = Depends(get_db)):
    """Deletes a company that nothing points at any more - 409 otherwise.

    What is purely the company's own setup goes with it in the same
    transaction: its work-site picks (the sites stay in the library), its
    holiday calendar, its monitoring policy, its packet settings and checklist
    templates, and the ticket-desk settings of its departments."""
    _require_unrestricted(user, db)
    row = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if row:
        refs = _entity_references(db, entity_id)
        if refs:
            raise HTTPException(409, f"This company still has {_join_phrases(refs)}. Move or remove them first.")
        from models import HrChecklistTemplate, HrHolidayPolicyAssignment, HrPacketSetting, MonitoringPolicy, TicketDepartment
        for model, column in ((HrCompanyWorkSite, HrCompanyWorkSite.company_id),
                              (HrCompanyHoliday, HrCompanyHoliday.company_id),
                              (HrHolidayPolicyAssignment, HrHolidayPolicyAssignment.company_id),
                              (MonitoringPolicy, MonitoringPolicy.company_id),
                              (HrPacketSetting, HrPacketSetting.entity_id),
                              (HrChecklistTemplate, HrChecklistTemplate.entity_id),
                              (TicketDepartment, TicketDepartment.company_id)):
            db.query(model).filter(column == entity_id).delete(synchronize_session=False)
        # The legacy one-company pointer on a library site (see HrWorkSite).
        db.query(HrWorkSite).filter(HrWorkSite.company == entity_id).update(
            {HrWorkSite.company: ""}, synchronize_session=False)
        db.delete(row); db.commit()
    return {"ok": True}


@router.post("/entities/{entity_id}/logo")
async def upload_entity_logo(entity_id: str, file: UploadFile = File(...),
                             user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Company logo for branding/signature use - same avatar bucket and size
    limit as employee photos (Sep 16, Neil: consistent company branding).

    Also accepts MP4 and MOV (Sep 17, Pranshu: "convenient to upload any live
    signature") - converted server-side to an animated GIF before storage,
    since no email client plays a raw video in a signature. The conversion
    is real CPU work (a worst-case noisy clip took 45s in testing), so it
    runs in a thread with a hard timeout rather than blocking this async
    endpoint - see main.py's reminders_loop for the same to_thread pattern
    and why it matters (Aug 2 instance-wide freeze incident).

    The endpoint stays `async` for that timeout, so the queries and the
    storage POST go to threads as well. The request's session is only ever
    used by one of those calls at a time, never by the loop alongside."""
    def _find():
        row = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
        if not row:
            raise HTTPException(404, "Entity not found")
        scope = hr_scope(user, db)
        if scope is not None and entity_id not in scope:
            raise HTTPException(404, "Entity not found")
        return row

    row = await asyncio.to_thread(_find)

    content_type = file.content_type or ""
    # Browsers send video/quicktime for .mov; some send video/mp4 for both
    # containers after a client-side re-mux, so fall back to the filename
    # suffix when the content-type alone can't tell them apart.
    _VIDEO_EXTENSIONS = {"video/mp4": ".mp4", "video/quicktime": ".mov"}
    video_ext = _VIDEO_EXTENSIONS.get(content_type)
    if not video_ext and (file.filename or "").lower().endswith((".mp4", ".mov")):
        video_ext = "." + file.filename.rsplit(".", 1)[-1].lower()
    if video_ext:
        data = await file.read()
        if len(data) > logo_video.MAX_SOURCE_VIDEO_BYTES:
            raise HTTPException(400, f"Video must be under {logo_video.MAX_SOURCE_VIDEO_BYTES // (1024 * 1024)} MB")
        try:
            data = await asyncio.wait_for(
                asyncio.to_thread(logo_video.video_to_gif, data, video_ext), timeout=60)
        except asyncio.TimeoutError:
            raise HTTPException(400, "Video took too long to convert - try a shorter or simpler clip")
        except logo_video.VideoConversionError as exc:
            raise HTTPException(400, str(exc))
        ext, content_type = "gif", "image/gif"
    else:
        ext = _IMAGE_TYPES.get(content_type)
        if not ext:
            raise HTTPException(400, "Logo must be JPEG, PNG, WebP, GIF, MP4, or MOV")
        data = await file.read()
        if len(data) > _MAX_AVATAR_BYTES:
            raise HTTPException(400, "Logo must be under 5 MB")

    def _store():
        path = f"entities/{entity_id}/{uuid.uuid4()}.{ext}"
        resp = httpx.post(
            f"{_SUPABASE_URL}/storage/v1/object/{_AVATAR_BUCKET}/{path}",
            headers={**_storage_headers(), "Content-Type": content_type,
                     "cache-control": "max-age=31536000"},
            content=data, timeout=60,
        )
        if not resp.is_success:
            # 424, not 502 (People review, 12/29/2026): the network in front
            # swaps a 502's body for its own page - see push_to_entra.
            raise HTTPException(424, f"Storage upload failed: {resp.text[:200]}")
        row.logo_url = f"{_SUPABASE_URL}/storage/v1/object/public/{_AVATAR_BUCKET}/{path}"
        row.updated_at = datetime.now(timezone.utc).isoformat()
        db.commit(); db.refresh(row)
        return _serialize_entity(row)

    return await asyncio.to_thread(_store)


@router.get("/entities/{entity_id}/signature-templates")
def entity_signature_templates(entity_id: str, color: Optional[str] = None,
                               user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """Every signature template pre-rendered with this company's real
    branding + placeholder person data, for the Settings picker (Pranshu,
    Sep 16: template is a company-wide admin choice, not personal; Sep 19:
    sign-off moved OUT to My Profile - each employee sets their own, admin
    no longer controls or previews it here)."""
    row = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if not row:
        raise HTTPException(404, "Entity not found")
    scope = hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Entity not found")
    from routers.myhr import admin_preview_templates, template_id
    import email_theme
    # `color` previews an unsaved pick; anything that is not a hex is ignored.
    pick = email_theme.normalize_hex(color or "") if color is not None else None
    return {
        "templates": admin_preview_templates(row, pick),
        "template": template_id(row.signature_template),
        "color": row.signature_color or "",
    }


# ── Sender template overrides - global, not tied to any company (Sep 22,
# Pranshu: "it will be for all whom email id we are adding so it should not
# be company specific"). Storage/validation logic lives in myhr.py
# (get_sender_overrides, SENDER_OVERRIDES_SETTING_KEY) since myhr.py is what
# actually renders them; this router only exposes the admin CRUD surface.
_MAX_SENDER_OVERRIDE_CUSTOM_FIELDS = 12


def _clean_custom_fields(raw) -> list:
    out = []
    for item in (raw or [])[:_MAX_SENDER_OVERRIDE_CUSTOM_FIELDS]:
        label = str((item or {}).get("label", "")).strip()[:60]
        value = str((item or {}).get("value", "")).strip()[:200]
        if label or value:
            out.append({"label": label, "value": value})
    return out


class SenderOverridesIn(BaseModel):
    overrides: list


def _sender_overrides_wide(db: Session, user: dict) -> bool:
    """May this caller read and change the sender overrides - company-wide
    People access (no company wall, no company-limited or team People grant)?"""
    from auth import company_scope
    return company_scope(user, db) is None and hr_scope(user, db) is None


@router.get("/signature-sender-overrides")
def get_signature_sender_overrides(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    from routers.myhr import get_sender_overrides, _render_override_signature, SIGNATURE_TEMPLATES
    # The overrides apply in every company and name addresses from any of
    # them (11/02/2026): a caller whose People reach is walled or limited
    # to some companies sees none; only a Super Administrator changes them.
    overrides = get_sender_overrides(db) if _sender_overrides_wide(db, user) else []
    return {
        "templates": [{"id": tid, "label": label} for tid, (label, _) in SIGNATURE_TEMPLATES.items()],
        # previewHtml is the SAVED state, re-rendered on every load - not live
        # while the admin is still typing, that's what the /preview endpoint
        # below is for.
        "senderOverrides": [{**grp, "previewHtml": _render_override_signature(grp)["html"]} for grp in overrides],
    }


@router.put("/signature-sender-overrides")
def save_signature_sender_overrides(body: SenderOverridesIn,
                                    user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    from routers.myhr import SIGNATURE_TEMPLATES, _OVERRIDE_FIELD_KEYS, SENDER_OVERRIDES_SETTING_KEY, _TEMPLATE_ALIASES
    import email_theme
    # Every company shares them (Neil, 11/02/2026): a Super Administrator's
    # to change; company-wide HR reads them (read only on the screen).
    import settings_walls
    settings_walls.require_super_admin_for_org(db, user, "Changing the sender template overrides")
    cleaned = []
    for grp in body.overrides:
        if not isinstance(grp, dict):
            continue
        tmpl = _TEMPLATE_ALIASES.get(grp.get("template"), grp.get("template"))
        if tmpl not in SIGNATURE_TEMPLATES:
            raise HTTPException(400, "Unknown signature template in sender override")
        # Free-typed (Sep 22, Pranshu: "admin should have the control to type
        # down the email id") - not restricted to Nexus employees, since this
        # is exactly how a shared mailbox with no HR record gets covered.
        # Only a bare "contains @" sanity check, no directory lookup.
        emails = sorted({str(x).strip().lower() for x in (grp.get("emails") or []) if "@" in str(x).strip()})
        if not emails:
            continue
        raw_fields = grp.get("fields") or {}
        fields = {k: str(raw_fields.get(k) or "").strip()[:300] for k in _OVERRIDE_FIELD_KEYS}
        fields["accent"] = email_theme.normalize_hex(fields["accent"]) or ""
        custom_fields = _clean_custom_fields(grp.get("customFields"))
        # Whatever order the admin last dragged into - only ever read back
        # key-by-key (myhr._ordered_row_values skips anything unrecognized),
        # so no validation needed beyond "is a list".
        field_order = [str(k) for k in (grp.get("fieldOrder") or []) if isinstance(k, str)]
        cleaned.append({
            "id": str(grp.get("id") or uuid.uuid4()),
            "label": str(grp.get("label") or "").strip()[:80],
            "emails": emails,
            "template": tmpl,
            "fields": fields,
            "customFields": custom_fields,
            "fieldOrder": field_order,
        })
    row = db.query(NexusSetting).filter(NexusSetting.key == SENDER_OVERRIDES_SETTING_KEY).first()
    if not row:
        row = NexusSetting(key=SENDER_OVERRIDES_SETTING_KEY)
        db.add(row)
    row.value = json.dumps(cleaned)
    row.updated_by = user["email"]
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return get_signature_sender_overrides(user=user, db=db)


class SenderOverridePreviewIn(BaseModel):
    template: str = "classic"
    fields: Optional[dict] = None
    custom_fields: Optional[list] = None
    field_order: Optional[list] = None


@router.post("/signature-sender-overrides/preview")
def preview_sender_override(body: SenderOverridePreviewIn,
                            user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """Live preview while the admin is still editing an override in the
    modal - nothing here is persisted. Reuses the exact same render path a
    real send would take (myhr._render_override_signature), so what's shown
    here is guaranteed to match what actually goes out."""
    from routers.myhr import _render_override_signature, _OVERRIDE_FIELD_KEYS, template_id
    tmpl = template_id(body.template)
    raw_fields = body.fields or {}
    grp = {
        "template": tmpl,
        "fields": {k: str(raw_fields.get(k) or "") for k in _OVERRIDE_FIELD_KEYS},
        "customFields": _clean_custom_fields(body.custom_fields),
        "fieldOrder": [str(k) for k in (body.field_order or []) if isinstance(k, str)],
    }
    return _render_override_signature(grp)


@router.post("/signature-sender-overrides/logo")
def upload_sender_override_logo(file: UploadFile = File(...),
                                user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Upload-and-return-a-URL only (Sep 22, Pranshu: "should be same as we
    upload in for normal employee") - an override isn't its own DB row (it
    lives inside the global signature-sender-overrides setting, only written
    on the section's whole-list Save), so there's no row here to attach the
    URL to; the frontend puts the returned URL straight into the in-progress
    override's fields.logoUrl."""
    import settings_walls
    settings_walls.require_super_admin_for_org(db, user, "Uploading a sender override logo")
    ext = _IMAGE_TYPES.get(file.content_type or "")
    if not ext:
        raise HTTPException(400, "Logo must be JPEG, PNG, WebP, or GIF")
    data = file.file.read()
    if len(data) > _MAX_AVATAR_BYTES:
        raise HTTPException(400, "Logo must be under 5 MB")
    path = f"signature-sender-overrides/{uuid.uuid4()}.{ext}"
    resp = httpx.post(
        f"{_SUPABASE_URL}/storage/v1/object/{_AVATAR_BUCKET}/{path}",
        headers={**_storage_headers(), "Content-Type": file.content_type, "cache-control": "max-age=31536000"},
        content=data, timeout=60,
    )
    if not resp.is_success:
        # 424, not 502 (People review, 12/29/2026) - see push_to_entra.
        raise HTTPException(424, f"Storage upload failed: {resp.text[:200]}")
    return {"logoUrl": f"{_SUPABASE_URL}/storage/v1/object/public/{_AVATAR_BUCKET}/{path}"}


# ── Group manager - one person overseeing ALL companies (the escalation step
# above each company's manager). A singleton, stored in nexus_settings.

_GROUP_MANAGER_KEY = "hr.group_manager_email"


class GroupManagerIn(BaseModel):
    email: Optional[str] = ""


@router.get("/group-manager")
def get_group_manager(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    row = db.query(NexusSetting).filter(NexusSetting.key == _GROUP_MANAGER_KEY).first()
    return {"email": (row.value if row else "") or ""}


@router.put("/group-manager")
def set_group_manager(body: GroupManagerIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    _require_unrestricted(user, db)   # oversees ALL companies by definition
    row = db.query(NexusSetting).filter(NexusSetting.key == _GROUP_MANAGER_KEY).first()
    if not row:
        row = NexusSetting(key=_GROUP_MANAGER_KEY)
        db.add(row)
    row.value = (body.email or "").strip().lower()
    row.updated_by = user["email"]
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return {"email": row.value}


# ── Departments - scoped to a company, NOT a Nexus-wide hardcoded list ──────────
# Companies are global (HrEntity); each one owns its own editable department set.
# Greens Global is seeded from the legacy hardcoded list the first time its
# departments are read; every other company starts empty. Whatever departments
# already exist as free-text on employee rows are backfilled non-destructively so
# nothing breaks the day we switch the form to this dropdown.
_DEFAULT_DEPTS = ["Operations", "Accounting", "IT", "Construction", "Facilities", "Marketing", "Real Estate", "Administration", "HR"]


def _dept_key(s: str) -> str:
    return (s or "").strip().lower()


def _is_primary_greens(e: HrEntity) -> bool:
    # Tolerate legal suffixes/punctuation: "Greens Global, Inc." must still match
    # (an exact-string check here once left the primary entity unseeded - the Add
    # Employee department dropdown came up empty and blocked the whole form).
    key = re.sub(r"[^a-z ]", "", _dept_key(e.name)).strip()
    return key == "greens" or key.startswith("greens global")


def _ensure_departments(db: Session, entity: HrEntity) -> None:
    """Seed + backfill this company's department list, idempotently."""
    existing = db.query(HrDepartment).filter(HrDepartment.company_id == entity.id).all()
    have = {_dept_key(d.name) for d in existing}
    now = datetime.now(timezone.utc).isoformat()
    nxt = max([d.sort_order for d in existing], default=-1) + 1
    to_add = []
    # 1) seed the standard list onto the primary Greens entity if it has none yet
    if not existing and _is_primary_greens(entity):
        to_add = list(_DEFAULT_DEPTS)
    # 2) backfill any department strings already sitting on this company's employees
    used = db.query(NexusEmployee.department).filter(NexusEmployee.company == entity.id).distinct().all()
    entity_key = _dept_key(entity.name or "")   # never let the company's OWN name become a department
    for (name,) in used:
        name = (name or "").strip()
        if not name or _dept_key(name) == entity_key:
            continue
        if _dept_key(name) not in have and name not in to_add:
            to_add.append(name)
    for name in to_add:
        if _dept_key(name) in have:
            continue
        db.add(HrDepartment(id=str(uuid.uuid4()), company_id=entity.id, name=name, sort_order=nxt, created_by="system", created_at=now))
        have.add(_dept_key(name)); nxt += 1
    if to_add:
        db.commit()


def _serialize_dept(d: HrDepartment) -> dict:
    return {"id": d.id, "name": d.name, "sortOrder": d.sort_order,
            "leadEmail": d.lead_email or "", "backupEmail": d.backup_email or "",
            # Weather Calls (Neil, 10/29/2026, weather_scope.py).
            "weather": bool(int(d.weather or 0)),
            # Its team in Microsoft Teams (Neil, 12/24/2026, department_teams.py).
            "team": department_teams.team_of(d)}


@router.get("/entities/{entity_id}/departments")
def list_departments(entity_id: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    entity = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if not entity:
        raise HTTPException(404, "Company not found")
    scope = hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Company not found")
    _ensure_departments(db, entity)
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).order_by(HrDepartment.sort_order, HrDepartment.name).all()
    return [_serialize_dept(d) for d in rows]


class DepartmentIn(BaseModel):
    name: str
    lead_email: str = ""     # the department head (Oct 15 2026) - optional when adding


@router.post("/entities/{entity_id}/departments", status_code=201)
def add_department(entity_id: str, body: DepartmentIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    entity = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if not entity:
        raise HTTPException(404, "Company not found")
    scope = hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Company not found")
    name = (body.name or "").strip()
    if not name:
        raise HTTPException(400, "Department name cannot be empty")
    if len(name) > 40:
        raise HTTPException(400, "Department name is too long (40 characters max)")
    if _dept_key(name) == _dept_key(entity.name or ""):
        raise HTTPException(400, "A department can't have the same name as the company")
    _ensure_departments(db, entity)
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).all()
    if any(_dept_key(r.name) == _dept_key(name) for r in rows):
        return [_serialize_dept(d) for d in sorted(rows, key=lambda d: (d.sort_order, d.name))]
    nxt = max([r.sort_order for r in rows], default=-1) + 1
    db.add(HrDepartment(id=str(uuid.uuid4()), company_id=entity_id, name=name, sort_order=nxt,
                        lead_email=(body.lead_email or "").strip().lower(),
                        created_by=user["email"], created_at=datetime.now(timezone.utc).isoformat()))
    db.commit()
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).order_by(HrDepartment.sort_order, HrDepartment.name).all()
    return [_serialize_dept(d) for d in rows]


class DepartmentUpdate(BaseModel):
    name:         Optional[str] = None
    lead_email:   Optional[str] = None
    backup_email: Optional[str] = None
    # Rain advisories and weather calls apply to this department's people
    # (Neil, 10/29/2026, weather_scope.py). None = leave as is.
    weather:      Optional[bool] = None
    # {id, channels: [{id, titles}]}; id "" = no team. None = leave as is.
    team:         Optional[dict] = None


def _my_teams(user: dict, db: Session) -> tuple:
    """(channels, why not): what the caller may see in Teams, on their own
    sign-in - the only places they may give a department."""
    from routers.timeclock import my_channels
    r = my_channels(user, db)
    return r.get("channels") or [], r.get("reason") or ""


@router.get("/entities/{entity_id}/departments/{dept_id}/team")
def department_team(entity_id: str, dept_id: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """What the department's Microsoft team sheet shows (Neil, 12/24/2026): who
    is in, who is waiting and why, and - for an Administrator, who may change
    it - the teams they can pick from and the job titles."""
    scope = hr_scope(user, db)
    row = db.query(HrDepartment).filter(HrDepartment.id == dept_id, HrDepartment.company_id == entity_id).first()
    if not row or (scope is not None and entity_id not in scope):
        raise HTTPException(404, "Department not found")
    may = int(user.get("level", 0) or 0) >= 4
    places, why = _my_teams(user, db) if may else ([], "")
    teams = {}
    for p in places:
        t = teams.setdefault(p["teamId"], {"id": p["teamId"], "name": p["teamName"], "channels": []})
        t["channels"].append({"id": p["channelId"], "name": p["channelName"], "type": p["membershipType"]})
    return {"mayChange": may, "teams": list(teams.values()), "reason": why,
            "titles": department_teams.title_choices(db, row) if may else [],
            **department_teams.people_of(db, row)}


@router.patch("/entities/{entity_id}/departments/{dept_id}")
def update_department(entity_id: str, dept_id: str, body: DepartmentUpdate,
                      user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Rename a department and/or set its head / backup. The head is THE
    department head everywhere (Pranshu, Oct 15 2026): ticket escalations,
    hiring screening, equipment reminders and the Contact Directory all read
    hr_departments.lead_email - never keep a second one."""
    row = db.query(HrDepartment).filter(HrDepartment.id == dept_id, HrDepartment.company_id == entity_id).first()
    if not row:
        raise HTTPException(404, "Department not found")
    scope = hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Department not found")
    people_before = (row.lead_email or "", row.backup_email or "", row.name or "")
    if body.name is not None:
        new_name = (body.name or "").strip()
        if not new_name:
            raise HTTPException(400, "Department name cannot be empty")
        if len(new_name) > 40:
            raise HTTPException(400, "Department name is too long (40 characters max)")
        siblings = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id,
                                                 HrDepartment.id != dept_id).all()
        if any(_dept_key(s.name) == _dept_key(new_name) for s in siblings):
            raise HTTPException(409, f"“{new_name}” already exists for this company")
        if new_name != row.name:
            # Employees carry the department as a NAME string, not an id - follow
            # the rename so nobody is left in a no-longer-pickable department.
            old_key = _dept_key(row.name)
            for e in db.query(NexusEmployee).filter(NexusEmployee.company == entity_id).all():
                if _dept_key(e.department or "") == old_key:
                    e.department = new_name
            row.name = new_name
    for field in ("lead_email", "backup_email"):
        val = getattr(body, field)
        if val is None:
            continue
        val = (val or "").strip().lower()
        # Curated People list only (CLAUDE.md) - a typo here would quietly
        # leave HR / IT / Accounting steps with nobody on them.
        if val and not db.query(NexusEmployee.id).filter(
                func.lower(NexusEmployee.work_email) == val,
                NexusEmployee.status.in_(["active", "onboarding"])).first():
            raise HTTPException(400, f"{val} is not an active person in Nexus People")
        setattr(row, field, val)
    if row.backup_email and row.backup_email == row.lead_email:
        raise HTTPException(400, "The backup has to be someone other than the department head")
    if body.weather is not None:
        row.weather = 1 if body.weather else 0
    if body.team is not None:
        # Whoever sets this decides who reads a team's channels: an
        # Administrator, and only for a team they are in themselves.
        if int(user.get("level", 0) or 0) < 4:
            raise HTTPException(403, "Only an Administrator can change a department's Microsoft team")
        places, why = _my_teams(user, db) if (body.team or {}).get("id") else ([], "")
        try:
            department_teams.set_team(row, body.team, places)
        except ValueError as e:
            raise HTTPException(400, f"{e} Teams could not be read: {why}" if why else str(e))
    if (row.lead_email or "", row.backup_email or "", row.name or "") != people_before:
        # Checklist steps owned by this department follow the new head / backup,
        # or the new name: HR, IT and Accounting steps go by it (Neil, Oct 22: one
        # company setup, applied everywhere; Pranshu, Oct 23: no owner setting).
        db.flush()
        import hr_checklists
        hr_checklists.resync_company(db, entity_id, user["email"].lower())
        # Open hiring decisions follow the new head too (Neil, 12/08/2026).
        import hiring_decision
        hiring_decision.resync_company(db, entity_id, user["email"].lower())
    db.commit()
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).order_by(HrDepartment.sort_order, HrDepartment.name).all()
    return [_serialize_dept(d) for d in rows]


@router.delete("/entities/{entity_id}/departments/{dept_id}")
def delete_department(entity_id: str, dept_id: str, reassign_to: Optional[str] = None,
                      user: dict = Depends(require_hr_delete), db: Session = Depends(get_db)):
    scope = hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Department not found")
    row = db.query(HrDepartment).filter(HrDepartment.id == dept_id, HrDepartment.company_id == entity_id).first()
    if row:
        # Move (or clear) anyone still tagged with this department FIRST - otherwise
        # _ensure_departments backfills it straight back from those employee records
        # on the next load, which is why a deleted department "came back on refresh".
        # reassign_to = another department name to merge people into, else blank
        # leaves them with no department.
        target = (reassign_to or "").strip()
        dept_key = _dept_key(row.name)
        for e in db.query(NexusEmployee).filter(NexusEmployee.company == entity_id).all():
            if _dept_key(e.department or "") == dept_key:
                e.department = target
        db.delete(row)
        db.flush()
        import hr_checklists                 # its open checklist steps go back to HR
        hr_checklists.resync_company(db, entity_id, user["email"].lower())
        import hiring_decision               # and its open hiring decisions follow
        hiring_decision.resync_company(db, entity_id, user["email"].lower())
        db.commit()
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).order_by(HrDepartment.sort_order, HrDepartment.name).all()
    return [_serialize_dept(d) for d in rows]


class WorkSiteIn(BaseModel):
    name:     str
    address:  Optional[str] = ""
    latitude: Optional[str] = ""
    longitude: Optional[str] = ""
    radius_m: Optional[int] = 150
    # The office's own internet address(es) - see timeclock._site_by_ip.
    office_ips: Optional[str] = ""
    # Optional: also add the new site to this company's list (adding a site from
    # a company's Work Sites tab). Blank = library only.
    company:  Optional[str] = ""
    notes:    Optional[str] = ""
    # True when latitude/longitude came from an address the person searched and
    # picked (Sep 30).
    address_verified: Optional[bool] = False
    # "google_link" when the point came from a pasted Google Maps link or
    # coordinates (map_link keeps what was pasted); "address" for a search pick.
    location_source: Optional[str] = ""
    map_link: Optional[str] = ""
    # The companies that use this location (Neil, Oct 1: pick them right in
    # the library - All, or some). None = leave the links alone.
    company_ids: Optional[List[str]] = None


class WorkSiteUpdate(BaseModel):
    name:     Optional[str] = None
    address:  Optional[str] = None
    latitude: Optional[str] = None
    longitude: Optional[str] = None
    radius_m: Optional[int] = None
    office_ips: Optional[str] = None
    notes:    Optional[str] = None
    address_verified: Optional[bool] = None
    location_source: Optional[str] = None
    map_link: Optional[str] = None
    company_ids: Optional[List[str]] = None


class CompanySitesIn(BaseModel):
    site_ids: List[str] = []


def _site_links(db: Session, site_ids=None) -> dict:
    """site_id -> [company_id, ...] from the company/site link table."""
    q = db.query(HrCompanyWorkSite)
    if site_ids is not None:
        q = q.filter(HrCompanyWorkSite.site_id.in_(list(site_ids)))
    out = {}
    for ln in q.all():
        out.setdefault(ln.site_id, []).append(ln.company_id)
    return out


def _serialize_site(s: HrWorkSite, companies=None) -> dict:
    return {
        "id": s.id, "name": s.name, "address": s.address, "latitude": s.latitude,
        "longitude": s.longitude, "radiusM": s.radius_m,
        "officeIps": getattr(s, "office_ips", "") or "",
        "companies": sorted(companies or []),
        "notes": s.notes, "createdAt": s.created_at, "updatedAt": s.updated_at,
        # '' = the point came from the old map pin; the UI asks for a re-check.
        "addressVerifiedAt": s.address_verified_at or "", "addressVerifiedBy": s.address_verified_by or "",
        "locationSource": getattr(s, "location_source", "") or "", "mapLink": getattr(s, "map_link", "") or "",
    }


def _clean_office_ips(raw: str) -> str:
    """A site's office internet addresses as stored: public IPs or small
    ranges, comma-separated. Refused: anything that is not an address, a
    private / reserved one (every home router hands those out), and a range
    wider than one office (/24, or /48 for IPv6) - a punch from it counts as
    at the site (timeclock._site_by_ip), so a wide range would excuse anyone."""
    out = []
    for part in re.split(r"[,\s]+", (raw or "").strip()):
        if not part:
            continue
        try:
            net = ipaddress.ip_network(part, strict=False)
        except ValueError:
            raise HTTPException(400, f"Office internet address: '{part}' is not an internet address.")
        if not net.network_address.is_global:
            raise HTTPException(400, f"Office internet address: {part} is a private address - use the office's public one.")
        if net.prefixlen < (24 if net.version == 4 else 48):
            raise HTTPException(400, f"Office internet address: {part} covers too many addresses - use the office's own address.")
        text = str(net.network_address) if net.num_addresses == 1 else str(net)
        if text not in out:
            out.append(text)
    if len(out) > 10:
        raise HTTPException(400, "Office internet address: 10 at most.")
    return ", ".join(out)


_LOCATION_SOURCES = ("", "address", "google_link")


def _check_location_source(source: str, link: str, has_point: bool) -> tuple:
    """(source, link) to store. A Google-link site must carry the Google Maps
    link (or coordinates) it came from - the record of where the point was
    taken - and a point; anything else is refused rather than half-saved."""
    from maps_link import MapLinkError, needs_resolving, parse_point
    source = (source or "").strip()
    link = (link or "").strip()[:2000]
    if source not in _LOCATION_SOURCES:
        raise HTTPException(400, "Unknown location source")
    if source != "google_link":
        return source, ""
    if not link or not has_point:
        raise HTTPException(400, "Paste the Google Maps link again - the site has no point from it yet")
    if not needs_resolving(link):
        try:
            parse_point(link)
        except MapLinkError as e:
            raise HTTPException(400, str(e))
    return source, link


def company_sites(db: Session, company_id: str):
    """The work sites a company's employees punch at: its picks from the global
    library (Neil, Sep 25 - Sacred Natural has one site, so its people must not
    resolve to a Greens office). A company that hasn't picked any yet (or a
    person with no company) falls back to every site, the behavior before the
    library existed, so an unconfigured company never breaks punching."""
    cid = (company_id or "").strip()
    if cid:
        rows = (db.query(HrWorkSite)
                .join(HrCompanyWorkSite, HrCompanyWorkSite.site_id == HrWorkSite.id)
                .filter(HrCompanyWorkSite.company_id == cid)
                .order_by(HrWorkSite.name).all())
        if rows:
            return rows
    return db.query(HrWorkSite).order_by(HrWorkSite.name).all()


def allowed_site_ids(emp) -> list:
    """The work sites a person may punch at (Charmi, Sep 29): HR can allow
    several, and ANY of them is on-site. [] = every site on their company's
    list. The single work_site_id from Sep 25 still counts as a one-site list."""
    ids = []
    raw = (getattr(emp, "work_site_ids", "") or "").strip()
    if raw:
        try:
            v = json.loads(raw)
            ids = [str(x).strip() for x in v if str(x).strip()] if isinstance(v, list) else []
        except ValueError:
            ids = []
    if not ids and (getattr(emp, "work_site_id", "") or "").strip():
        ids = [emp.work_site_id.strip()]
    return ids


def _set_allowed_sites(emp, ids: list) -> None:
    """Store the allowed list; work_site_id mirrors it only while it is ONE
    site, so an older build reading that column still sees the truth."""
    ids = list(dict.fromkeys(i for i in ids if i))
    emp.work_site_ids = json.dumps(ids) if ids else ""
    emp.work_site_id = ids[0] if len(ids) == 1 else ""


def _link_site(db: Session, company_id: str, site_id: str, email: str) -> bool:
    lid = f"{company_id}:{site_id}"
    if db.query(HrCompanyWorkSite).filter(HrCompanyWorkSite.id == lid).first():
        return False
    db.add(HrCompanyWorkSite(id=lid, company_id=company_id, site_id=site_id, created_by=email,
                             created_at=datetime.now(timezone.utc).isoformat()))
    return True


def _set_site_companies(db: Session, site_id: str, company_ids: list, scope, email: str) -> None:
    """Make `company_ids` the companies using a location (Neil, Oct 1 - picked
    in the library form: All, or some). A company-scoped admin changes only
    their own companies' links; links to companies outside their scope are
    kept as they are. Unknown company ids are refused."""
    wanted = list(dict.fromkeys(str(c).strip() for c in (company_ids or []) if str(c).strip()))
    if wanted:
        known = {e.id for e in db.query(HrEntity.id).filter(HrEntity.id.in_(wanted)).all()}
        missing = [c for c in wanted if c not in known]
        if missing:
            raise HTTPException(404, "Company not found")
    if scope is not None:
        outside = [c for c in wanted if c not in scope]
        if outside:
            raise HTTPException(403, "Pick only your own companies - your People access is limited to specific companies")
    current = set(_site_links(db, [site_id]).get(site_id, []))
    changeable = current if scope is None else {c for c in current if c in scope}
    for cid in changeable - set(wanted):
        db.query(HrCompanyWorkSite).filter(HrCompanyWorkSite.company_id == cid,
                                           HrCompanyWorkSite.site_id == site_id).delete(synchronize_session=False)
    for cid in wanted:
        _link_site(db, cid, site_id, email)


def _assert_site_editable(db: Session, site_id: str, scope) -> None:
    """A library site is shared, so a company-scoped admin may only change or
    delete one that no company outside their scope uses."""
    if scope is None:
        return
    used_by = set(_site_links(db, [site_id]).get(site_id, []))
    if used_by - set(scope):
        raise HTTPException(403, "Another company uses this location - ask an admin with access to every company")


@router.get("/work-sites")
def list_work_sites(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """The global work-site library - every site, with the companies using it.
    Readable in full by every HR admin: a site is entered once and any company
    can pick it."""
    rows = db.query(HrWorkSite).order_by(HrWorkSite.name).all()
    links = _site_links(db)
    return [_serialize_site(s, links.get(s.id)) for s in rows]


@router.post("/work-sites")
def create_work_site(body: WorkSiteIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    if not body.name.strip():
        raise HTTPException(400, "name is required")
    company = (body.company or "").strip()
    scope = hr_scope(user, db)
    # A company-scoped admin's new location must belong to one of their
    # companies - from a company's tab (`company`) or picked in the form.
    if scope is not None and company not in scope and not (body.company_ids or []):
        raise HTTPException(403, "Pick one of your companies - your People access is limited to specific companies")
    if company and not db.query(HrEntity).filter(HrEntity.id == company).first():
        raise HTTPException(404, "Company not found")
    now = datetime.now(timezone.utc).isoformat()
    row = HrWorkSite(
        id=str(uuid.uuid4()), name=body.name.strip(), address=(body.address or "").strip(),
        latitude=(body.latitude or "").strip(), longitude=(body.longitude or "").strip(),
        radius_m=body.radius_m if body.radius_m is not None else 150,
        office_ips=_clean_office_ips(body.office_ips),
        company="", notes=body.notes or "",
        created_by=user["email"], created_at=now, updated_at=now,
    )
    row.location_source, row.map_link = _check_location_source(
        body.location_source, body.map_link, bool(row.latitude and row.longitude))
    if (body.address_verified or row.location_source) and row.latitude and row.longitude:
        row.address_verified_at, row.address_verified_by = now, user["email"]
    db.add(row)
    # Added from a company = in the library for everyone AND on that company's
    # list (Neil, Sep 25: "if you add it from the company, it should go into
    # global also").
    if company:
        _link_site(db, company, row.id, user["email"])
    if body.company_ids is not None:
        db.flush()
        _set_site_companies(db, row.id, body.company_ids + ([company] if company else []), scope, user["email"])
    db.commit(); db.refresh(row)
    return _serialize_site(row, _site_links(db, [row.id]).get(row.id))


@router.patch("/work-sites/{site_id}")
def update_work_site(site_id: str, body: WorkSiteUpdate, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    row = db.query(HrWorkSite).filter(HrWorkSite.id == site_id).first()
    if not row:
        raise HTTPException(404, "Location not found")
    _assert_site_editable(db, site_id, hr_scope(user, db))
    if body.name is not None and not body.name.strip():
        raise HTTPException(400, "name cannot be empty")
    before = (row.latitude or "", row.longitude or "")
    fields = body.model_dump(exclude_unset=True)
    verified = fields.pop("address_verified", None)
    source = fields.pop("location_source", None)
    link = fields.pop("map_link", None)
    company_ids = fields.pop("company_ids", None)
    if fields.get("office_ips") is not None:
        fields["office_ips"] = _clean_office_ips(fields["office_ips"])
    if company_ids is not None:
        _set_site_companies(db, site_id, company_ids, hr_scope(user, db), user["email"])
    for key, value in fields.items():
        if value is None:
            continue
        setattr(row, key, value.strip() if isinstance(value, str) and key != "notes" else value)
    row.updated_at = datetime.now(timezone.utc).isoformat()
    # Coordinates from a picked address mark the site verified; coordinates
    # that changed any other way (an older client, the API) clear it, so the
    # badge never vouches for a point nobody checked against an address.
    if source is not None:
        row.location_source, row.map_link = _check_location_source(
            source, link or "", bool(row.latitude and row.longitude))
    if (verified or (source and row.location_source)) and row.latitude and row.longitude:
        row.address_verified_at, row.address_verified_by = row.updated_at, user["email"]
    elif (row.latitude or "", row.longitude or "") != before:
        # Moved some other way (an older client, the API): nothing vouches
        # for the new point any more.
        row.address_verified_at, row.address_verified_by = "", ""
        row.location_source, row.map_link = "", ""
    db.commit(); db.refresh(row)
    return _serialize_site(row, _site_links(db, [row.id]).get(row.id))


class MapLinkIn(BaseModel):
    link: str


@router.post("/work-sites/resolve-link")
def resolve_work_site_link(body: MapLinkIn, user: dict = Depends(require_hr_write)):
    """The point in a pasted Google Maps link or coordinates (Sep 30): the
    place's own pin when the link has one, a dropped pin, or - flagged as
    `view` - only where the map was looking. Short share links are opened on
    the server, Google hosts only (maps_link.resolve_link). Plain def: the
    short-link fetch runs on a worker thread, never the event loop."""
    from maps_link import MapLinkError, resolve_link
    link = (body.link or "").strip()
    if len(link) > 2000:
        raise HTTPException(400, "That link is too long to be a Google Maps link")
    try:
        point = resolve_link(link)
    except MapLinkError as e:
        raise HTTPException(422, str(e))
    # The location's address comes from the same link (Neil, Oct 1): read off
    # the link, or looked up from the point, written the US way. "" = HR types it.
    from site_address import address_for
    return {**point, **address_for(point)}


_FENCE_CHECK_DAYS = 30


@router.get("/work-sites/fence-check")
def work_site_fence_check(lat: float, lng: float, radius_m: int = 150, site_id: str = "",
                          user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """Before a site's point or radius is saved: the last 30 days of located
    punches near the proposed fence, and how many fall inside it - and inside
    the SAVED fence when editing, so a point that would turn a crew's on-site
    punches into Out of Location shows up before it is saved. Same rule as the
    time clock's verdict (GPS accuracy credit capped at 150 m; a fix worse
    than 500 m never counts as inside). Punches of the viewer's companies
    only; no names leave the server, only dots and counts."""
    from maps_link import haversine_m
    from models import TimePunch
    from datetime import timedelta
    from sqlalchemy import func
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        raise HTTPException(400, "Invalid point")
    radius = max(25, min(int(radius_m or 150), 5000))
    old = None
    if site_id:
        st = db.query(HrWorkSite).filter(HrWorkSite.id == site_id).first()
        try:
            if st:
                old = (float(st.latitude), float(st.longitude), max(25, int(st.radius_m or 150)))
        except (TypeError, ValueError):
            old = None
    since = (datetime.now(timezone.utc) - timedelta(days=_FENCE_CHECK_DAYS + 1)).strftime("%Y-%m-%d")
    q = (db.query(TimePunch.lat, TimePunch.lng, TimePunch.accuracy_m, TimePunch.employee_email)
         .filter(TimePunch.voided == 0, TimePunch.local_date >= since,
                 TimePunch.lat != "", TimePunch.lng != "", TimePunch.kind.in_(("in", "out"))))
    scope = hr_scope(user, db)
    if scope is not None:
        emails = [e.lower() for (e,) in db.query(NexusEmployee.work_email)
                  .filter(NexusEmployee.company.in_(list(scope))).all() if e]
        if not emails:
            return {"days": _FENCE_CHECK_DAYS, "near": 0, "inside": 0, "people": 0,
                    "savedInside": 0 if old else None, "points": []}
        q = q.filter(func.lower(TimePunch.employee_email).in_(emails))

    def _in(d, acc, r):
        return acc <= 500 and max(0.0, d - min(acc, 150)) <= r

    near = inside = saved_inside = 0
    people = set()
    points = []
    reach = radius + 1000
    for plat_s, plng_s, acc, email in q.all():
        try:
            plat, plng = float(plat_s), float(plng_s)
        except (TypeError, ValueError):
            continue
        acc = max(0, int(acc or 0))
        if old and _in(haversine_m(plat, plng, old[0], old[1]), acc, old[2]):
            saved_inside += 1
        d = haversine_m(plat, plng, lat, lng)
        if d > reach:
            continue
        near += 1
        hit = _in(d, acc, radius)
        if hit:
            inside += 1
            people.add((email or "").lower())
        if len(points) < 600:
            points.append({"lat": round(plat, 6), "lng": round(plng, 6), "accuracyM": acc,
                           "distanceM": int(round(d)), "inside": hit})
    return {"days": _FENCE_CHECK_DAYS, "near": near, "inside": inside, "people": len(people),
            "savedInside": saved_inside if old else None, "points": points}


@router.delete("/work-sites/{site_id}")
def delete_work_site(site_id: str, user: dict = Depends(require_hr_delete), db: Session = Depends(get_db)):
    """Removes the site from the library and from every company using it -
    409 while a person is assigned to it.

    Removed people count (include_deleted): restoring one would bring back an
    assignment to a site that is gone. Punches and location pings that name
    the site are history - they neither block nor get deleted."""
    row = db.query(HrWorkSite).filter(HrWorkSite.id == site_id).first()
    if row:
        _assert_site_editable(db, site_id, hr_scope(user, db))
        # work_site_ids is a JSON list in a text column: narrow in SQL, then
        # read the list itself so an id inside a longer one cannot match.
        assigned = [e for e in (db.query(NexusEmployee).execution_options(include_deleted=True)
                                .filter(or_(NexusEmployee.work_site_id == site_id,
                                            NexusEmployee.work_site_ids.contains(site_id))).all())
                    if site_id == (e.work_site_id or "").strip() or site_id in allowed_site_ids(e)]
        if assigned:
            binned = sum(1 for e in assigned if e.deleted_at)
            who = _count_phrase(len(assigned), "employee", "employees", binned, "removed, still restorable")
            raise HTTPException(409, f"This work site is still assigned to {who}. "
                                     "Assign them to another site first.")
        db.query(HrCompanyWorkSite).filter(HrCompanyWorkSite.site_id == site_id).delete(synchronize_session=False)
        db.delete(row); db.commit()
    return {"ok": True}


@router.post("/entities/{entity_id}/work-sites")
def add_company_work_sites(entity_id: str, body: CompanySitesIn, user: dict = Depends(require_hr_write),
                           db: Session = Depends(get_db)):
    """Add library sites to a company's list - one, several, or all of them."""
    scope = hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Company not found")
    if not db.query(HrEntity).filter(HrEntity.id == entity_id).first():
        raise HTTPException(404, "Company not found")
    wanted = {(s or "").strip() for s in body.site_ids if (s or "").strip()}
    known = ({sid for (sid,) in db.query(HrWorkSite.id).filter(HrWorkSite.id.in_(list(wanted))).all()}
             if wanted else set())
    added = sum(1 for sid in known if _link_site(db, entity_id, sid, user["email"]))
    db.commit()
    return {"ok": True, "added": added}


@router.delete("/entities/{entity_id}/work-sites/{site_id}")
def remove_company_work_site(entity_id: str, site_id: str, user: dict = Depends(require_hr_write),
                             db: Session = Depends(get_db)):
    """Take a site off one company's list. It stays in the library for everyone."""
    scope = hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Company not found")
    db.query(HrCompanyWorkSite).filter(HrCompanyWorkSite.company_id == entity_id,
                                       HrCompanyWorkSite.site_id == site_id).delete(synchronize_session=False)
    site = db.query(HrWorkSite).filter(HrWorkSite.id == site_id).first()
    if site and (site.company or "") == entity_id:
        site.company = ""   # else main.py's link backfill would re-add it on the next boot
    # This company's people allowed at the site lose it; with none left they
    # go back to "any company site".
    for emp in db.query(NexusEmployee).filter(NexusEmployee.company == entity_id).all():
        ids = allowed_site_ids(emp)
        if site_id in ids:
            _set_allowed_sites(emp, [i for i in ids if i != site_id])
    db.commit()
    return {"ok": True}


# ---------------------------------------------------------------------------
# Company holiday calendar (Sep 18, Pranshu) - per company, not central. A row
# is either picked from a country's public holidays (source="public") or
# typed in by hand (source="manual"); once created it's just a flat date +
# name with no ongoing link back to the public-holiday API.
#
# Every country in the picker (frontend/src/lib/countries.js - all ~195 ISO
# 3166-1 countries) can be tried; not every one has public-holiday data
# behind it, and that's fine - an admin whose country isn't covered just adds
# holidays manually. Two free, keyless sources, tried in order:
#   1. date.nager.at - clean JSON, but only ~204 countries/territories, and
#      notably NOT India, Singapore, Taiwan, Vietnam, or Saudi Arabia (Sep
#      18: India selected here returned a 500 - date.nager.at answers 204 No
#      Content for a country it doesn't have, and the old code called
#      resp.json() on that empty body outside the try/except, so the crash
#      escaped unhandled instead of degrading to "no data").
#   2. Google's public per-country holiday calendars (the ones every Google
#      Calendar user can already subscribe to under Settings -> Holidays) as
#      a fallback for a short list of major countries confirmed missing from
#      Nager - each entry below was verified by hand (curl'd and checked for
#      a real 200 + holiday data) rather than guessed, since Google's
#      calendar-id naming isn't a predictable function of the ISO code (e.g.
#      "en.indian", not "en.india") and a wrong guess is exactly the kind of
#      silent 500 this fix exists to stop happening again.
# A country in neither source returns 404 with a clear message, never a 500.
# ---------------------------------------------------------------------------
# The fetchers moved to holiday_sources.py (Oct 29 2026, holiday policies) -
# imported here so older callers keep working.
from holiday_sources import (_GOOGLE_HOLIDAY_CALENDARS, _fetch_google_holidays,  # noqa: E402,F401
                             _fetch_nager_holidays)
import holiday_sources  # noqa: E402
import holiday_policies  # noqa: E402


_HOLIDAY_TYPES = holiday_policies.HOLIDAY_TYPES
_HOLIDAY_TYPE_WORDS = "Mandatory, Optional or Half Day"


class CompanyHolidayIn(BaseModel):
    date:         str             # YYYY-MM-DD
    name:         str
    source:       Optional[str] = "manual"   # "manual" | "public"
    country_code: Optional[str] = ""
    type:         Optional[str] = "mandatory"   # "mandatory" | "optional" | "half_day"
    # The holiday's real date when the company takes it on another day (Oct 29
    # 2026: Independence Day 07/04/2027 is a Sunday, taken Monday 07/05/2027).
    actual_date:  Optional[str] = ""


class CompanyHolidayPatchIn(BaseModel):
    """PATCH a company holiday. `{type}` alone is the Sep 22 shape and still
    works. On a policy holiday a change makes it this company's own version
    (overridden = 1) until Reset To Policy."""
    type: Optional[str] = None
    date: Optional[str] = None
    name: Optional[str] = None


def _serialize_holiday(h: HrCompanyHoliday) -> dict:
    return {
        # "Washington's Birthday" (old Nager rows) shows as Presidents' Day.
        "id": h.id, "date": h.date, "name": holiday_policies.display_name(h.name, h.country_code or ""),
        "source": h.source, "countryCode": h.country_code, "type": h.type or "mandatory", "createdAt": h.created_at,
        "policyId": h.policy_id or "", "policyKey": h.policy_key or "",
        "actualDate": h.actual_date or "", "overridden": bool(h.overridden),
    }


def _country_codes(country_code: str) -> list:
    return [c for c in (country_code or "").split(",") if c]


def _holiday_audit(db: Session, user: dict, action: str, resource_type: str, resource_id: str, details: dict) -> None:
    """One audit row per holiday write, in the same transaction as the write."""
    from models import AuditLog
    db.add(AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                    user_role=str(user.get("role") or ""), action=action, resource_type=resource_type,
                    resource_id=resource_id or "", details=json.dumps(details, default=str)[:4000]))


def _require_company_in_scope(user: dict, db: Session, entity_id: str, *, must_exist: bool = False) -> None:
    scope = hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Company not found")
    if must_exist and not db.query(HrEntity.id).filter(HrEntity.id == entity_id).first():
        raise HTTPException(404, "Company not found")


def _create_or_merge_holiday(db: Session, entity_id: str, *, date_: str, name_: str,
                             source_: str, code: str, type_: str, actor_email: str,
                             actual_date_: str = "") -> HrCompanyHoliday:
    """The shared "add one of the company's own holidays" path. A public
    holiday picked for a second country merges onto the existing row (see
    create_company_holiday). Policy rows (source "policy") never merge."""
    now = datetime.now(timezone.utc).isoformat()
    source_ = source_ if source_ in ("manual", "public") else "manual"
    type_ = type_ if type_ in _HOLIDAY_TYPES else "mandatory"
    if source_ == "public" and code:
        existing = (db.query(HrCompanyHoliday)
                    .filter(HrCompanyHoliday.company_id == entity_id, HrCompanyHoliday.date == date_,
                            HrCompanyHoliday.name == name_, HrCompanyHoliday.source == "public").first())
        if existing:
            codes = _country_codes(existing.country_code)
            if code not in codes:
                codes.append(code)
                existing.country_code = ",".join(sorted(codes))
                existing.updated_at = now
                db.flush()
            return existing
    actual = (actual_date_ or "").strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", actual) or actual == date_:
        actual = ""
    row = HrCompanyHoliday(
        id=str(uuid.uuid4()), company_id=entity_id, date=date_, name=name_,
        source=source_, country_code=code, type=type_, actual_date=actual,
        created_by=actor_email, created_at=now, updated_at=now,
    )
    db.add(row)
    db.flush()
    return row


@router.get("/entities/{entity_id}/holidays")
def list_company_holidays(entity_id: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    _require_company_in_scope(user, db, entity_id)
    rows = (db.query(HrCompanyHoliday).filter(HrCompanyHoliday.company_id == entity_id)
            .order_by(HrCompanyHoliday.date).all())
    return [_serialize_holiday(h) for h in rows]


@router.post("/entities/{entity_id}/holidays")
def create_company_holiday(entity_id: str, body: CompanyHolidayIn,
                           user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """One of the company's OWN holidays (policy_id ''), picked from a source
    list or typed in."""
    _require_company_in_scope(user, db, entity_id)
    if not holiday_policies.valid_iso((body.date or "").strip()):
        raise HTTPException(400, "Pick a valid date for the holiday")
    if not body.name.strip():
        raise HTTPException(400, "Give the holiday a name")
    # 1 date, 1 company (Pranshu, Sep 21): the SAME public holiday picked for a
    # second country on this company's calendar merges onto the ONE existing row
    # instead of creating a duplicate - country_code becomes a comma-separated
    # list ("IN,US") rather than a second row. Payroll matching
    # (_company_holidays_for_employee) checks membership in that list.
    row = _create_or_merge_holiday(
        db, entity_id, date_=body.date.strip(), name_=body.name.strip(),
        source_=body.source or "manual", code=(body.country_code or "").strip().upper(),
        type_=body.type or "mandatory", actor_email=user["email"],
        actual_date_=body.actual_date or "")
    _holiday_audit(db, user, "Added a company holiday", "company_holiday", row.id,
                   {"company": entity_id, "date": row.date, "name": row.name, "type": row.type,
                    "countries": row.country_code})
    db.commit(); db.refresh(row)
    return _serialize_holiday(row)


@router.patch("/entities/{entity_id}/holidays/{holiday_id}")
def update_company_holiday(entity_id: str, holiday_id: str, body: CompanyHolidayPatchIn,
                           year: Optional[int] = None,
                           user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Change a company holiday's type, date or name. On a policy holiday the
    change is this company's own (overridden = 1): later policy edits leave
    it alone until Reset To Policy. The real date (actual_date) is kept - a
    policy holiday moved off its real date remembers it. Answers the row
    (the Sep 22 shape) with the company's calendar beside it."""
    _require_company_in_scope(user, db, entity_id)
    row = db.query(HrCompanyHoliday).filter(HrCompanyHoliday.id == holiday_id,
                                             HrCompanyHoliday.company_id == entity_id).first()
    if not row:
        raise HTTPException(404, "Holiday not found")
    changes = {}
    if body.type is not None:
        if body.type not in _HOLIDAY_TYPES:
            raise HTTPException(400, f"The type must be {_HOLIDAY_TYPE_WORDS}")
        if body.type != (row.type or "mandatory"):
            changes["type"] = body.type
    if body.date is not None:
        d = body.date.strip()
        if not holiday_policies.valid_iso(d):
            raise HTTPException(400, "Pick a valid date for the holiday")
        if d != row.date:
            changes["date"] = d
    if body.name is not None:
        n = body.name.strip()
        if not n:
            raise HTTPException(400, "Give the holiday a name")
        if n != row.name:
            changes["name"] = n
    if changes:
        before = {k: getattr(row, k) for k in changes}
        # A holiday moved off its real date remembers it: a policy holiday,
        # and (Oct 29 2026 review) a company's own one picked from a public
        # list - Observe On moves those through here too.
        if "date" in changes and not row.actual_date and (row.policy_id or (row.source or "") == "public"):
            row.actual_date = row.date
        if row.policy_id:
            row.overridden = 1
        for k, v in changes.items():
            setattr(row, k, v)
        if row.actual_date and row.actual_date == row.date:
            row.actual_date = ""
        row.updated_at = datetime.now(timezone.utc).isoformat()
        _holiday_audit(db, user, "Changed a company holiday", "company_holiday", row.id,
                       {"company": entity_id, "policyId": row.policy_id or "", "before": before, "after": changes})
        db.commit(); db.refresh(row)
    out = _serialize_holiday(row)
    out["calendar"] = holiday_policies.company_calendar(db, entity_id, year)
    return out


@router.post("/entities/{entity_id}/holidays/{holiday_id}/reset")
def reset_company_holiday(entity_id: str, holiday_id: str, year: Optional[int] = None,
                          user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Reset To Policy: the company's change to a policy holiday is dropped
    and the row takes the policy's date, type and name again."""
    _require_company_in_scope(user, db, entity_id)
    row = db.query(HrCompanyHoliday).filter(HrCompanyHoliday.id == holiday_id,
                                             HrCompanyHoliday.company_id == entity_id).first()
    if not row:
        raise HTTPException(404, "Holiday not found")
    if not row.policy_id:
        raise HTTPException(400, "This is the company's own holiday - there is no policy to reset it to")
    policy = db.query(HrHolidayPolicy).filter(HrHolidayPolicy.id == row.policy_id).first()
    if not policy:
        raise HTTPException(404, "Policy not found")
    row.overridden = 0
    result = holiday_policies.sync(db, policy, [entity_id], actor=user["email"])
    _holiday_audit(db, user, "Reset a company holiday to its policy", "company_holiday", holiday_id,
                   {"company": entity_id, "policyId": policy.id, "key": row.policy_key, "sync": result})
    db.commit()
    return holiday_policies.company_calendar(db, entity_id, year)


@router.delete("/entities/{entity_id}/holidays/{holiday_id}")
def delete_company_holiday(entity_id: str, holiday_id: str, country_code: Optional[str] = None,
                           user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Removes one of the company's own holidays. A POLICY holiday is skipped
    for this company instead (the same as Skip For This Company) - deleting
    the row alone would only bring it back on the next policy save."""
    _require_company_in_scope(user, db, entity_id)
    row = db.query(HrCompanyHoliday).filter(HrCompanyHoliday.id == holiday_id,
                                             HrCompanyHoliday.company_id == entity_id).first()
    if row:
        if row.policy_id:
            policy = db.query(HrHolidayPolicy).filter(HrHolidayPolicy.id == row.policy_id).first()
            a = holiday_policies.assignment(db, row.policy_id, entity_id) if policy else None
            if policy and a:
                key, date_, name_, changed = row.policy_key, row.date, row.name, bool(row.overridden)
                result = holiday_policies.skip_holiday(db, policy, a, key, actor=user["email"])
                _holiday_audit(db, user, "Skipped a policy holiday for a company", "holiday_policy", policy.id,
                               {"company": entity_id, "key": key, "date": date_,
                                "name": name_, "keptChange": changed, "sync": result})
                db.commit()
                return {"ok": True, "skipped": True}
        # Dropping just ONE country off a merged multi-country row ("IN,US" ->
        # "US") keeps the row; the row is only removed once its last country
        # goes, or when no specific country was given (the trash icon - remove
        # the whole date+company entry).
        codes = _country_codes(row.country_code)
        cc = (country_code or "").strip().upper()
        if cc and cc in codes and len(codes) > 1:
            codes.remove(cc)
            row.country_code = ",".join(sorted(codes))
            row.updated_at = datetime.now(timezone.utc).isoformat()
            _holiday_audit(db, user, "Removed a country from a company holiday", "company_holiday", row.id,
                           {"company": entity_id, "date": row.date, "name": row.name, "country": cc})
            db.commit()
            return _serialize_holiday(row)
        _holiday_audit(db, user, "Removed a company holiday", "company_holiday", row.id,
                       {"company": entity_id, "date": row.date, "name": row.name})
        db.delete(row); db.commit()
    return {"ok": True}


# ── Holiday policies (Neil, Oct 29 2026 - docs/superpowers/specs/
# 2026-10-29-holiday-policies-design.md; holiday_policies.py). A policy is a
# named set of holidays that applies LIVE to the companies it is assigned to:
# every save, assign, unassign, skip and unskip runs holiday_policies.sync in
# the same transaction, which materializes it into hr_company_holidays (the
# one table every reader uses). EDITING a policy stays with the company that
# created it (_require_policy_owner, Pranshu Sep 22); assigning one to a
# company is open to whoever administers that company. ─────────────────────

class HolidayPolicyHolidayIn(BaseModel):
    key:          Optional[str] = ""
    date:         str
    actualDate:   Optional[str] = ""
    name:         str
    type:         Optional[str] = "mandatory"
    countries:    Optional[list[str]] = None
    country_code: Optional[str] = ""       # the Sep 22 shape, read when `countries` is absent
    scope:        Optional[str] = ""
    tentative:    Optional[bool] = False
    source:       Optional[str] = "manual"


class HolidayPolicyIn(BaseModel):
    name:        str
    description: Optional[str] = None
    weekendRule: Optional[str] = None
    holidays:    list[HolidayPolicyHolidayIn] = []
    companies:   Optional[list[str]] = None   # the companies it applies to (replaces the set)
    companyId:   Optional[str] = ""           # the owner, on create (company_id also read)
    company_id:  Optional[str] = ""


class HolidayCopyYearIn(BaseModel):
    fromYear: int
    toYear:   int


class HolidaySkipIn(BaseModel):
    key:  str
    skip: bool = True


def _policy_holidays_from_body(body: HolidayPolicyIn, existing: list = None) -> list:
    """The body's holidays, validated and normalized. `existing` = the
    policy's holidays before this save: a holiday sent without its key keeps
    the key it has (a rename never re-keys it - Oct 29 2026 review)."""
    if not (body.name or "").strip():
        raise HTTPException(400, "Give the policy a name")
    if body.weekendRule is not None and body.weekendRule not in holiday_policies.WEEKEND_RULES:
        raise HTTPException(400, "Pick one of the weekend rules")
    for h in body.holidays:
        label = (h.name or "").strip() or "A holiday"
        if not (h.name or "").strip():
            raise HTTPException(400, "Every holiday needs a name")
        if not holiday_policies.valid_iso((h.date or "").strip()):
            raise HTTPException(400, f"{label} needs a valid date")
        if (h.actualDate or "").strip() and not holiday_policies.valid_iso(h.actualDate.strip()):
            raise HTTPException(400, f"{label} has an invalid real date")
        if h.type and h.type not in _HOLIDAY_TYPES:
            raise HTTPException(400, f"The type of {label} must be {_HOLIDAY_TYPE_WORDS}")
    rows = []
    for h in body.holidays:
        d = h.model_dump()
        d["date"] = d["date"].strip()
        d["actualDate"] = (d.get("actualDate") or "").strip()
        d["name"] = d["name"].strip()
        rows.append(d)
    return holiday_policies.normalize_holidays(rows, existing)


def _assignments_by_policy(db: Session) -> dict:
    """{policy_id: [assignment]} - one per company (the oldest, should a
    duplicate ever exist)."""
    from models import HrHolidayPolicyAssignment
    out: dict = {}
    seen = set()
    for a in (db.query(HrHolidayPolicyAssignment)
              .order_by(HrHolidayPolicyAssignment.assigned_at, HrHolidayPolicyAssignment.id).all()):
        if (a.policy_id, a.company_id) in seen:
            continue
        seen.add((a.policy_id, a.company_id))
        out.setdefault(a.policy_id, []).append(a)
    return out


def _serialize_policy(p: HrHolidayPolicy, db: Session = None, user: dict = None,
                      assigns: list = None, names: dict = None, scope=None) -> dict:
    holidays = holiday_policies.policy_holidays(p)
    out = {
        "id": p.id, "name": p.name, "description": p.description or "", "weekendRule": p.weekend_rule or "keep",
        "companyId": p.company_id or "", "holidays": holidays, "years": holiday_policies.holiday_years(holidays),
        "createdAt": p.created_at, "updatedAt": p.updated_at,
    }
    if db is not None:
        if assigns is None:
            assigns = _assignments_by_policy(db).get(p.id, [])
        if names is None:
            names = {e.id: e.name for e in db.query(HrEntity.id, HrEntity.name).all()}
        if user is not None and scope is None:
            scope = hr_scope(user, db)
        out["companies"] = sorted(
            ({"id": a.company_id, "name": names.get(a.company_id, a.company_id),
              "skipped": len(holiday_policies.skipped_keys(a))}
             for a in assigns if scope is None or a.company_id in scope),
            key=lambda c: (c["name"] or "").lower())
        # Companies outside the caller's scope that the policy still applies
        # to - counted, never named, so "Delete" and "Save" can say so.
        out["otherCompanies"] = sum(1 for a in assigns if scope is not None and a.company_id not in scope)
        out["canEdit"] = scope is None or (p.company_id or "") in scope
    return out


def _require_policy_owner(user: dict, db: Session, policy: HrHolidayPolicy) -> None:
    """Assigning a policy is open to every company - that's the whole point of
    a shared library. Editing/deleting one is scoped to the company that
    created it (Pranshu, Sep 22: "should be only editable by the company by
    which it was created"), the same way hr_scope narrows every other
    HR-admin surface - an unrestricted admin can still touch any policy, a
    scoped one only their own company's."""
    scope = hr_scope(user, db)
    if scope is not None and (policy.company_id or "") not in scope:
        raise HTTPException(403, "Only the company that created this policy can edit or delete it")


def _replace_assignments(db: Session, user: dict, policy_id: str, requested: list) -> dict:
    """The policy applies to `requested` from now on. A scoped admin may only
    name companies in their scope; assignments to companies they cannot see
    are kept as they are. {added: [ids], removed: [ids]}."""
    from models import HrHolidayPolicyAssignment
    scope = hr_scope(user, db)
    req = {c.strip() for c in (requested or []) if c and c.strip()}
    if scope is not None and any(c not in scope for c in req):
        raise HTTPException(404, "Company not found")
    if req:
        known = {r.id for r in db.query(HrEntity.id).filter(HrEntity.id.in_(list(req))).all()}
        if req - known:
            raise HTTPException(404, "Company not found")
    current: dict = {}
    for a in (db.query(HrHolidayPolicyAssignment).filter(HrHolidayPolicyAssignment.policy_id == policy_id)
              .order_by(HrHolidayPolicyAssignment.assigned_at, HrHolidayPolicyAssignment.id).all()):
        current.setdefault(a.company_id, []).append(a)
    now = datetime.now(timezone.utc).isoformat()
    added, removed = [], []
    for cid in sorted(req - set(current)):
        db.add(HrHolidayPolicyAssignment(id=str(uuid.uuid4()), policy_id=policy_id, company_id=cid, skipped=[],
                                         assigned_by=user["email"], assigned_at=now))
        added.append(cid)
    for cid, rows_ in current.items():
        if cid not in req and (scope is None or cid in scope):
            for a in rows_:
                db.delete(a)
            removed.append(cid)
    try:
        db.flush()
    except IntegrityError:
        # The same company was assigned by another request a moment ago
        # (ux_hr_holiday_policy_assignments_policy_company) - nothing of this
        # save is kept; the editor reloads and tries again.
        db.rollback()
        raise HTTPException(409, "This policy was just assigned somewhere else - reload it and save again")
    return {"added": added, "removed": removed}


def _owner_company(db: Session, user: dict, body: HolidayPolicyIn) -> str:
    scope = hr_scope(user, db)
    owner = (body.companyId or body.company_id or "").strip()
    if not owner:
        for c in body.companies or []:
            if c and (scope is None or c in scope):
                owner = c
                break
    if not owner:
        me = db.query(NexusEmployee).filter(NexusEmployee.work_email == user["email"]).first()
        if me and me.company and (scope is None or me.company in scope):
            owner = me.company
    if not owner:
        raise HTTPException(400, "Pick the company that owns this policy")
    if scope is not None and owner not in scope:
        raise HTTPException(404, "Company not found")
    return owner


@router.get("/holiday-policies")
def list_holiday_policies(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    rows = db.query(HrHolidayPolicy).order_by(HrHolidayPolicy.name).all()
    by_policy = _assignments_by_policy(db)
    names = {e.id: e.name for e in db.query(HrEntity.id, HrEntity.name).all()}
    scope = hr_scope(user, db)
    return [_serialize_policy(p, db, user, by_policy.get(p.id, []), names, scope) for p in rows]


@router.post("/holiday-policies")
def create_holiday_policy(body: HolidayPolicyIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    holidays = _policy_holidays_from_body(body)
    owner = _owner_company(db, user, body)
    now = datetime.now(timezone.utc).isoformat()
    row = HrHolidayPolicy(
        id=str(uuid.uuid4()), name=body.name.strip(), company_id=owner, holidays=holidays,
        description=(body.description or "").strip(), weekend_rule=body.weekendRule or "keep",
        created_by=user["email"], created_at=now, updated_at=now,
    )
    db.add(row); db.flush()
    assigned = _replace_assignments(db, user, row.id, body.companies) if body.companies is not None else None
    result = holiday_policies.sync(db, row, actor=user["email"])
    _holiday_audit(db, user, "Created a holiday policy", "holiday_policy", row.id,
                   {"name": row.name, "owner": owner, "holidays": len(holidays), "weekendRule": row.weekend_rule,
                    "assignments": assigned, "sync": result})
    db.commit(); db.refresh(row)
    return {"policy": _serialize_policy(row, db, user), "sync": result}


@router.patch("/holiday-policies/{policy_id}")
def update_holiday_policy(policy_id: str, body: HolidayPolicyIn,
                          user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Re-saves the whole policy (the editor sends the full holiday list) and
    every company it applies to follows in the same transaction - except the
    holidays a company skipped or changed for itself."""
    row = db.query(HrHolidayPolicy).filter(HrHolidayPolicy.id == policy_id).first()
    if not row:
        raise HTTPException(404, "Policy not found")
    _require_policy_owner(user, db, row)
    holidays = _policy_holidays_from_body(body, holiday_policies.policy_holidays(row))
    before = {"name": row.name, "holidays": len(row.holidays or []), "weekendRule": row.weekend_rule}
    assigned = _replace_assignments(db, user, row.id, body.companies) if body.companies is not None else None
    row.name = body.name.strip()
    if body.description is not None:
        row.description = body.description.strip()
    if body.weekendRule is not None:
        row.weekend_rule = body.weekendRule
    row.holidays = holidays
    row.updated_at = datetime.now(timezone.utc).isoformat()
    result = holiday_policies.sync(db, row, actor=user["email"])
    _holiday_audit(db, user, "Changed a holiday policy", "holiday_policy", row.id,
                   {"before": before, "after": {"name": row.name, "holidays": len(holidays),
                                                "weekendRule": row.weekend_rule},
                    "assignments": assigned, "sync": result})
    db.commit(); db.refresh(row)
    return {"policy": _serialize_policy(row, db, user), "sync": result}


@router.post("/holiday-policies/{policy_id}/preview")
def preview_holiday_policy(policy_id: str, body: HolidayPolicyIn,
                           user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """What saving this body would do to each company ("Updates N
    companies") - nothing is written. `policy_id` "new" previews a policy not
    saved yet."""
    policy = None
    if policy_id != "new":
        policy = db.query(HrHolidayPolicy).filter(HrHolidayPolicy.id == policy_id).first()
        if not policy:
            raise HTTPException(404, "Policy not found")
        _require_policy_owner(user, db, policy)
    holidays = _policy_holidays_from_body(body, holiday_policies.policy_holidays(policy) if policy else None)
    scope = hr_scope(user, db)
    target = None
    if body.companies is not None:
        req = {c.strip() for c in body.companies if c and c.strip()}
        if scope is not None and any(c not in scope for c in req):
            raise HTTPException(404, "Company not found")
        if policy is not None and scope is not None:
            from models import HrHolidayPolicyAssignment
            req |= {a.company_id for a in db.query(HrHolidayPolicyAssignment)
                    .filter(HrHolidayPolicyAssignment.policy_id == policy.id).all() if a.company_id not in scope}
        target = req
    return holiday_policies.preview(db, policy, holidays, target,
                                    visible=None if scope is None else set(scope))


@router.post("/holiday-policies/{policy_id}/copy-year")
def copy_holiday_policy_year(policy_id: str, body: HolidayCopyYearIn,
                             user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Copy To <next year>: the policy's holidays of fromYear rebuilt for
    toYear from the public sources by (country, name), the policy's weekend
    rule applied. Nothing is saved - the editor adds the rows and saves.
    Sync def: the source fetches run in the thread pool, never on the loop."""
    policy = db.query(HrHolidayPolicy).filter(HrHolidayPolicy.id == policy_id).first()
    if not policy:
        raise HTTPException(404, "Policy not found")
    for y in (body.fromYear, body.toYear):
        if not 1900 <= int(y) <= 2200:
            raise HTTPException(400, "Pick a year between 1900 and 2200")
    return holiday_policies.copy_year(policy, body.fromYear, body.toYear)


@router.delete("/holiday-policies/{policy_id}")
def delete_holiday_policy(policy_id: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Unassigns the policy everywhere (its holidays leave every company,
    except the ones a company changed for itself - those stay as the
    company's own), then deletes it."""
    row = db.query(HrHolidayPolicy).filter(HrHolidayPolicy.id == policy_id).first()
    result = None
    if row:
        _require_policy_owner(user, db, row)
        result = holiday_policies.unassign_all(db, row, actor=user["email"])
        _holiday_audit(db, user, "Deleted a holiday policy", "holiday_policy", row.id,
                       {"name": row.name, "holidays": len(row.holidays or []), "sync": result})
        db.delete(row); db.commit()
    return {"ok": True, "sync": result}


def _persist_keys(policy: HrHolidayPolicy) -> None:
    """A Sep 22 policy's holidays get their keys written down the first time
    it is assigned, so the company rows point at stable keys."""
    if any(not (h or {}).get("key") for h in (policy.holidays or [])):
        policy.holidays = holiday_policies.policy_holidays(policy)


def _assign_policy(db: Session, user: dict, entity_id: str, policy_id: str, *,
                   confirm: bool = False, replace: Optional[list] = None) -> tuple:
    """Assign a policy to a company. A NEW assignment that would land beside
    holidays already on the calendar (holiday_policies.assign_clashes: the
    same day for an overlapping country, or the same holiday within 3 days -
    "Washington's Birthday" is "Presidents' Day") answers 409 with them
    (Oct 29 2026 review), until the admin chooses: `confirm` = Keep Both, or
    `replace` = the ids they ticked - ONLY the company's own rows among those
    clashes are removed, never another policy's row and never a row that
    does not clash. Assigning again what is already assigned just re-syncs."""
    from models import HrHolidayPolicyAssignment
    _require_company_in_scope(user, db, entity_id, must_exist=True)
    policy = db.query(HrHolidayPolicy).filter(HrHolidayPolicy.id == policy_id).first()
    if not policy:
        raise HTTPException(404, "Policy not found")
    _persist_keys(policy)
    a = holiday_policies.assignment(db, policy_id, entity_id)
    replaced = []
    if a is None:
        clashes = holiday_policies.assign_clashes(db, policy, entity_id)
        wanted = [i.strip() for i in (replace or []) if i and i.strip()]
        if wanted:
            own = {c["id"] for c in clashes if c["replaceable"]}
            if any(i not in own for i in wanted):
                raise HTTPException(400, "Only this company's own holidays that clash with the policy can be replaced")
            for row in (db.query(HrCompanyHoliday)
                        .filter(HrCompanyHoliday.company_id == entity_id, HrCompanyHoliday.id.in_(wanted)).all()):
                if row.policy_id:
                    continue      # belt and braces: another policy's row is never removed here
                replaced.append({"id": row.id, "date": row.date, "name": row.name, "countries": row.country_code})
                db.delete(row)
            db.flush()
        elif clashes and not confirm:
            n = len(clashes)
            raise HTTPException(409, {
                "message": (f"{n} {'holiday is' if n == 1 else 'holidays are'} already on this calendar - "
                            f"replace {'it' if n == 1 else 'them'} with the policy's or keep both"),
                "policy": {"id": policy.id, "name": policy.name}, "clashes": clashes})
        try:
            with db.begin_nested():
                db.add(HrHolidayPolicyAssignment(id=str(uuid.uuid4()), policy_id=policy_id, company_id=entity_id,
                                                 skipped=[], assigned_by=user["email"],
                                                 assigned_at=datetime.now(timezone.utc).isoformat()))
        except IntegrityError:
            pass    # assigned by another request a moment ago (a double click) - the same as already assigned
    result = holiday_policies.sync(db, policy, [entity_id], actor=user["email"])
    _holiday_audit(db, user, "Assigned a holiday policy to a company", "holiday_policy", policy.id,
                   {"company": entity_id, "name": policy.name, "sync": result, "replaced": replaced,
                    "keptBoth": bool(confirm and not replaced)})
    return policy, result


@router.get("/entities/{entity_id}/holiday-calendar")
def company_holiday_calendar(entity_id: str, year: Optional[int] = None,
                             user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """The company face of Settings > Companies > Holiday Calendar: the
    policies assigned to it, its effective holidays for the year (policy and
    own), the policy holidays it skipped and the policies it could add."""
    _require_company_in_scope(user, db, entity_id)
    return holiday_policies.company_calendar(db, entity_id, year)


@router.post("/entities/{entity_id}/holiday-policies/{policy_id}")
def assign_holiday_policy(entity_id: str, policy_id: str, year: Optional[int] = None, confirm: bool = False,
                          replace: Optional[str] = None,
                          user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Assign A Policy. 409 {message, policy, clashes} when its holidays would
    land beside ones already on the calendar; then `confirm=true` keeps both
    and `replace=<id>,<id>` removes the company's own rows the admin ticked
    (see _assign_policy)."""
    _assign_policy(db, user, entity_id, policy_id, confirm=confirm,
                   replace=(replace or "").split(",") if replace else None)
    db.commit()
    return holiday_policies.company_calendar(db, entity_id, year)


@router.delete("/entities/{entity_id}/holiday-policies/{policy_id}")
def unassign_holiday_policy(entity_id: str, policy_id: str, year: Optional[int] = None,
                            user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """The policy no longer applies to this company: its holidays leave the
    calendar, except the ones the company changed - those stay as its own."""
    from models import HrHolidayPolicyAssignment
    _require_company_in_scope(user, db, entity_id)
    policy = db.query(HrHolidayPolicy).filter(HrHolidayPolicy.id == policy_id).first()
    if not policy:
        raise HTTPException(404, "Policy not found")
    for a in (db.query(HrHolidayPolicyAssignment)
              .filter(HrHolidayPolicyAssignment.policy_id == policy_id,
                      HrHolidayPolicyAssignment.company_id == entity_id).all()):
        db.delete(a)
    result = holiday_policies.sync(db, policy, [entity_id], actor=user["email"])
    _holiday_audit(db, user, "Unassigned a holiday policy from a company", "holiday_policy", policy.id,
                   {"company": entity_id, "name": policy.name, "sync": result})
    db.commit()
    return holiday_policies.company_calendar(db, entity_id, year)


@router.post("/entities/{entity_id}/holiday-policies/{policy_id}/skip")
def skip_policy_holiday(entity_id: str, policy_id: str, body: HolidaySkipIn, year: Optional[int] = None,
                        user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Skip For This Company (skip=true) / Restore (skip=false) one policy
    holiday. A holiday the company had changed keeps its change while
    skipped, and Restore brings it back changed (Oct 29 2026 review)."""
    _require_company_in_scope(user, db, entity_id)
    policy = db.query(HrHolidayPolicy).filter(HrHolidayPolicy.id == policy_id).first()
    if not policy:
        raise HTTPException(404, "Policy not found")
    a = holiday_policies.assignment(db, policy_id, entity_id)
    if not a:
        raise HTTPException(404, "This policy is not assigned to this company")
    key = (body.key or "").strip()
    if body.skip and key not in {h["key"] for h in holiday_policies.policy_holidays(policy)}:
        raise HTTPException(404, "Holiday not found in this policy")
    if body.skip:
        result = holiday_policies.skip_holiday(db, policy, a, key, actor=user["email"])
    else:
        result = holiday_policies.restore_holiday(db, policy, a, key, actor=user["email"])
    _holiday_audit(db, user, "Skipped a policy holiday for a company" if body.skip
                   else "Restored a policy holiday for a company", "holiday_policy", policy.id,
                   {"company": entity_id, "key": key, "sync": result})
    db.commit()
    return holiday_policies.company_calendar(db, entity_id, year)


@router.post("/entities/{entity_id}/holidays/apply-policy/{policy_id}")
def apply_holiday_policy(entity_id: str, policy_id: str, confirm: bool = False,
                         user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """The Sep 22 "Apply" - now an alias for ASSIGN (Oct 29 2026): the policy
    applies LIVE to the company (later policy edits follow) instead of being
    copied once. Answers the old shape: {applied, holidays}. The same 409 as
    Assign when it would land beside holidays already there (confirm=true
    keeps both)."""
    _assign_policy(db, user, entity_id, policy_id, confirm=confirm)
    db.commit()
    rows = (db.query(HrCompanyHoliday).filter(HrCompanyHoliday.company_id == entity_id)
            .order_by(HrCompanyHoliday.date).all())
    applied = sum(1 for r in rows if r.policy_id == policy_id)
    return {"applied": applied, "holidays": [_serialize_holiday(h) for h in rows]}


@router.get("/public-holidays")
def public_holidays(country: str = "US", year: Optional[int] = None, user: dict = Depends(require_hr_read)):
    """A country's public holidays for a year from holiday_sources (Oct 29
    2026 shape: {country, year, source, partial, note, holidays: [{date (the
    REAL date), weekday, name, scope, suggestedType, tentative, observed}]}).
    Sync def (not async) - FastAPI runs it in the thread pool, so the
    outbound calls can't stall the event loop (CLAUDE.md's Aug 2 note)."""
    country = (country or "US").strip().upper()
    yr = year or datetime.now(timezone.utc).year
    if not 1900 <= yr <= 2200:
        raise HTTPException(400, "Pick a year between 1900 and 2200")
    result = holiday_sources.public_holidays(country, yr)
    if result is None:
        raise HTTPException(404, "No public holiday data available for this country yet - add holidays manually instead")
    return result


# ---------------------------------------------------------------------------
# HR Section B - Compensation + Bank (salary-restricted: hr_comp grant / owner)
# ---------------------------------------------------------------------------
class CompensationIn(BaseModel):
    compensation: Optional[dict] = None   # {base, payBasis, frequency, currency, effectiveDate, history[]}
    bank:         Optional[list] = None   # [{holder, number, routingOrIfsc, type, bankName}]
    gstin:        Optional[str] = None    # contractor's GSTIN, kept in compensation JSON beside the bank list (Oct 21)
    pan:          Optional[str] = None    # PAN (India): the SAME compliance.pan, edited here beside the GSTIN too (Oct 23)


@router.get("/employees/{eid}/compensation")
def get_compensation(eid: str, user: dict = Depends(require_comp_read_or_manager),
                     _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    _assert_scope(row, hr_scope(user, db))
    if hr_team_limited(user):
        # A manager's read-only view of a direct report (Oct 7): pay, history
        # and benefits - never the bank accounts.
        _direct_report_or_404(user, row, db)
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
    what: str                    # nationalId | bank
    id:   Optional[str] = ""     # which bank account


@router.post("/employees/{eid}/reveal")
def reveal_number(eid: str, body: RevealIn, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """The whole National ID or one bank account number, on a press of Show
    (Neil, 12/29/2026). Each one is recorded before it is answered. The ID is
    for whoever edits the record in HR's own view; an account number is pay:
    the Pay & Benefits grant and the fresh sign-in."""
    people_guard.refuse_acting(user, "Showing a number")
    if body.what not in person_secrets.SHOWN:
        raise HTTPException(400, "Nothing to show")
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    scope = hr_scope(user, db)
    _assert_scope(row, scope)
    if body.what == "bank":
        if is_team_scope(scope) or not _has_comp(user, db):
            raise HTTPException(403, "Pay & Benefits access is needed to show an account number")
        require_stepup(user, db)
        value = person_secrets.bank_number(row, body.id or "")
    else:
        import auth
        if is_team_scope(scope) or not (int(user.get("level", 0) or 0) >= auth._LEVELS["administrator"]
                                        or auth._module_level(user["email"], "hr", db) >= 2):
            raise HTTPException(403, "Only HR shows a National ID")
        value = person_secrets.national_id(row)
    if not value:
        raise HTTPException(404, "No number on file")
    person_secrets.note_shown(db, user, row, body.what)
    return JSONResponse({"value": value}, headers={"Cache-Control": "no-store"})   # never kept by a cache


PAY_ON_FILE = ("Their pay changes through Change Pay on their profile - it sends the letter "
               "they sign and keeps the history. Everything else here can still be saved.")
# What locks with the amount once pay is on file (Neil, 12/29/2026; PayTab.jsx LOCKED_WITH_PAY).
_LOCKED_WITH_PAY = ("payBasis", "frequency", "currency")


@router.put("/employees/{eid}/compensation")
def save_compensation(eid: str, body: CompensationIn, user: dict = Depends(require_hr_comp_write),
                      _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    _assert_scope(row, hr_scope(user, db))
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
        if old_base.strip() and _pay_amount(old_base) != _pay_amount(new_base):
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
    gstin = _norm_gstin(gstin_in)   # 400 before anything is committed
    if gstin != ((row.compensation or {}).get("gstin") or ""):
        comp = dict(row.compensation or {})
        if gstin:
            comp["gstin"] = gstin
        else:
            comp.pop("gstin", None)
        row.compensation = comp
    if body.pan is not None:
        # One PAN per person: Compliance and Pay & Benefits edit the same field.
        compliance = _norm_compliance({**(row.compliance or {}), "pan": body.pan})   # 400 before any commit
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
def get_workers_comp(eid: str, user: dict = Depends(require_hr_comp_read),
                     _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    _assert_scope(row, hr_scope(user, db))
    return workers_comp_out(db, row.id)


@router.post("/employees/{eid}/workers-comp")
def add_workers_comp(eid: str, body: WorkersCompIn, user: dict = Depends(require_hr_comp_write),
                     _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "Pay")   # never through Act As (Neil, 12/29/2026)
    from models import WorkersCompRate
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    _assert_scope(row, hr_scope(user, db))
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


# ---------------------------------------------------------------------------
# HR Section B5 - Assets tab: LIVE read from Item Management (no duplication).
# HR-gated so an HR user without an inventory grant can still see what a person
# holds. Source of truth stays in items.py; this only reads.
# ---------------------------------------------------------------------------
from sqlalchemy import func
from models import Item, ItemCheckout


@router.get("/employees/{eid}/assets")
def employee_assets(eid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    email = (emp.work_email or "").strip().lower()
    if not email:
        return {"assignments": [], "checkouts": []}
    assignments = db.query(Item).filter(
        func.lower(Item.assigned_to_email) == email, Item.deleted_at == ""
    ).all()
    checkouts = db.query(ItemCheckout).filter(
        func.lower(ItemCheckout.requested_by_email) == email,
        ItemCheckout.status.in_(["allocated", "pending_receipt"]),
    ).all()
    return {
        "assignments": [{
            "id": i.id, "name": i.name, "serial": i.serial_number, "type": i.item_type,
            "status": i.status, "assignedAt": i.assigned_at, "photoUrl": i.photo_url,
        } for i in assignments],
        "checkouts": [{
            "id": c.id, "itemName": c.item_name, "itemType": c.item_type, "status": c.status,
            "days": c.days, "allocatedAt": c.allocated_at, "handedOverAt": c.handed_over_at,
        } for c in checkouts],
    }


# ---------------------------------------------------------------------------
# HR Section: Work Logs (Beginning/End-of-day) on the People profile. HR-gated
# so an HR user can see it without a Time-module grant. Source of truth stays
# in timeclock.py (TimeBod/TimePunch); this only reads.
# ---------------------------------------------------------------------------
from models import TimeBod, TimePunch
from datetime import timedelta
from shift_day import shift_bounds_by_day


@router.get("/employees/{eid}/bod")
def employee_bod_log(eid: str, start: str = "", end: str = "",
                     user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """Defaults to the trailing 7 days (today inclusive); pass start/end
    (YYYY-MM-DD) to page back through older history."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    email = (emp.work_email or "").strip().lower()
    if not email:
        return {"start": start, "end": end, "logs": []}
    # Today on THEIR clock (People review, 12/29/2026): a post is filed under
    # the person's own day, so by the UTC day someone in India did not see
    # this morning's post until 5:30 AM their time. Their own zone, else the
    # one their shift or company gives, else Pacific - the zone Closed That
    # Day reads below. Asked only when the range was not given.
    if start and end:
        today = None
    else:
        import item_due
        import person_zone
        today = item_due.local_today(person_zone.of(emp) or item_due.zone_for(db, email))
    end_d = end or today.strftime("%Y-%m-%d")
    start_d = start or (today - timedelta(days=6)).strftime("%Y-%m-%d")
    rows = (db.query(TimeBod)
            .filter(TimeBod.employee_email == email, TimeBod.kind.in_(("bod", "eod")),
                    TimeBod.message != "(sent outside Nexus)",
                    TimeBod.local_date >= start_d, TimeBod.local_date <= end_d)
            .order_by(TimeBod.created_at.desc()).limit(200).all())

    # The actual clock-in/out time (from TimePunch, the punch of record) beside
    # each BOD/EOD post - "in" backs a BOD, "out" backs an EOD. Paired by SHIFT,
    # the payroll rule (shift_day.py, Oct 2): a workday's clock-in, and the
    # clock-out that closed that shift even when it came after midnight - a
    # 6:30 PM - 2:30 AM shift shows its 2:30 AM clock-out on the evening's day,
    # not the next one. A day holding several shifts brackets them: the first
    # clock-in, the last clock-out. One calendar day either side is fetched so
    # shifts that cross the range edges still pair.
    dates = sorted({r.local_date for r in rows})
    punch_in_at, punch_out_at, punch_tz = {}, {}, {}
    if dates:
        lo = (datetime.strptime(dates[0], "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")
        hi = (datetime.strptime(dates[-1], "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")
        punches = (db.query(TimePunch)
                   .filter(TimePunch.employee_email == email, TimePunch.local_date >= lo,
                           TimePunch.local_date <= hi,
                           TimePunch.voided == 0, TimePunch.kind.in_(("in", "out")))
                   .order_by(TimePunch.at.asc()).all())
        for day, b in shift_bounds_by_day(punches).items():
            if b["first_in"]:
                punch_in_at[day] = b["first_in"]
                punch_tz[("bod", day)] = b["in_tz"]
            if b["last_out"]:
                punch_out_at[day] = b["last_out"]
                punch_tz[("eod", day)] = b["out_tz"]

    # What they closed on each of those days (Neil, 12/27/2026): one read for
    # the range, named only where this reader could open it. A failure here
    # never takes the posts with it.
    import work_day
    try:
        closed = work_day.closed_by_day(db, user, email, start_d, end_d)
    except Exception as e:
        print(f"[work-logs] what {eid} closed could not be read: {type(e).__name__}: {e}")
        db.rollback()
        closed = None   # the screen says so; never an empty day
    return {"start": start_d, "end": end_d, "closed": closed, "logs": [{
        "id": r.id, "kind": r.kind, "date": r.local_date,
        "message": r.message or "", "tasks": r.tasks or "", "at": r.created_at,
        "punchAt": (punch_in_at if r.kind == "bod" else punch_out_at).get(r.local_date, ""),
        # The punching device's UTC offset (JS getTimezoneOffset) - the screen
        # shows the employee's own wall-clock time, not the viewer's.
        "punchTz": punch_tz.get((r.kind, r.local_date)),
    } for r in rows]}


# ---------------------------------------------------------------------------
# Work mode (Neil, Sep 19): a person is EITHER remote - may punch from anywhere,
# a contractual arrangement - OR must be at ANY company work site. HR flips one
# switch; nobody is assigned a location. This replaces the per-person geofence
# (Aug 25), which let an admin pin one person to one address. The URL keeps its
# old name so a browser still running the previous build does not 404; a
# location sent by that build is ignored. Scope-enforced like every other {eid}
# endpoint (out-of-company people 404).
# ---------------------------------------------------------------------------

# work_remote: 0 = On-Site, 1 = Remote, 2 = Hybrid (Neil, Oct 22 2026: usual
# sites some days, remote on others). Readers use bool(), so Hybrid is
# "remote allowed" everywhere a punch is judged.
_WORK_MODES = {"onsite": 0, "remote": 1, "hybrid": 2}


# People > Time & Scheduling's Time Clock switches -> the nexus_employees column.
_EXEMPT_FIELDS = {"monitoring": "monitoring_exempt", "bod": "bod_exempt", "timeTracking": "time_tracking_exempt"}


def _exemptions(db: Session, emp: NexusEmployee) -> dict:
    """Each Time Clock exemption: the person's own switch, and the role / group
    that already turns it on for them ("" = none) - that one is changed in
    Settings > Access, never here."""
    from routers.timeclock import exempt_via
    em = (emp.work_email or "").strip().lower()
    return {key: {"own": bool(getattr(emp, col, 0)), "via": exempt_via(db, em, col) if em else ""}
            for key, col in _EXEMPT_FIELDS.items()}


def _geofence_payload(emp: NexusEmployee, db: Session) -> dict:
    code = int(emp.work_remote or 0)
    return {
        "exemptions": _exemptions(db, emp),
        "mode": {1: "remote", 2: "hybrid"}.get(code, "onsite"),
        "remote": bool(code),   # builds older than Hybrid read only this
        # Allowed work sites (Sep 29): [] = any company site. workSiteId is
        # the Sep 25 single pick, kept for builds that still read it.
        "workSiteIds": allowed_site_ids(emp),
        "workSiteId": (emp.work_site_id or "").strip(),
        "setBy": emp.geofence_set_by or "",
        "setAt": emp.geofence_set_at or "",
    }


@router.get("/employees/{eid}/access")
def employee_access_read(eid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """The Access tab, READ ONLY, for a manager looking at their team in
    People (Oct 6): the person's job role, groups and module levels - the same
    resolution the administrators' Access tab shows - and nothing to change."""
    from routers.jobroles import effective_access
    emp = _assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == eid).first(), hr_scope(user, db))
    if not emp or not (emp.work_email or "").strip():
        raise HTTPException(404, "Employee not found")
    return effective_access((emp.work_email or "").strip().lower(), user=user, db=db)


@router.get("/employees/{eid}/geofence")
def get_geofence(eid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """Whether the person is remote, the work sites everyone else must punch
    from, and their most recent LOCATED punch (so HR can look at where it was)."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    last = None
    email = (emp.work_email or "").strip().lower()
    if email:
        last = (db.query(TimePunch)
                .filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                        TimePunch.lat != "", TimePunch.lng != "")
                .order_by(TimePunch.at.desc()).first())
    last_loc = None
    if last:
        last_loc = {"lat": last.lat, "lng": last.lng, "accuracyM": int(last.accuracy_m or 0),
                    "at": last.at, "workSiteName": last.work_site_name or "",
                    "geoStatus": last.geo_status or ""}
    # Only the person's company's sites are pickable (plus whatever they are
    # already pinned to, so the picker never shows a blank for a live pin).
    pool = list(company_sites(db, emp.company or ""))
    pinned = [i for i in allowed_site_ids(emp) if all(s.id != i for s in pool)]
    if pinned:
        pool += db.query(HrWorkSite).filter(HrWorkSite.id.in_(pinned)).all()
    sites = [{"id": s.id, "name": s.name or "", "address": s.address or "", "radiusM": int(s.radius_m or 150)}
             for s in pool if ((s.latitude or "") and (s.longitude or "")) or s.id in allowed_site_ids(emp)]
    return {"geofence": _geofence_payload(emp, db), "lastPunchLocation": last_loc, "workSites": sites}


class GeofenceIn(BaseModel):
    remote:   Optional[bool] = None
    # "onsite" | "remote" | "hybrid"; wins over remote when both are sent.
    mode:     Optional[str] = None
    # An HrWorkSite.id to pin this person to, "" to clear (any site). Omitted = unchanged.
    work_site_id: Optional[str] = None
    # The sites this person may punch at (Sep 29); [] = any company site.
    # Omitted = unchanged. Wins over work_site_id when both are sent.
    work_site_ids: Optional[List[str]] = None
    # Sent by builds older than Sep 19; accepted so they do not 422, never used.
    lat:      Optional[str] = None
    lng:      Optional[str] = None
    radius_m: Optional[int] = None
    label:    Optional[str] = None
    source:   Optional[str] = None
    # The person's own Time Clock exemptions (12/01/2026). Omitted = unchanged.
    monitoring_exempt:    Optional[bool] = None
    bod_exempt:           Optional[bool] = None
    time_tracking_exempt: Optional[bool] = None


OWN_EXEMPTIONS = "You can't change your own Time Clock exemptions - ask another administrator."


@router.put("/employees/{eid}/geofence")
def set_geofence(eid: str, body: GeofenceIn, user: dict = Depends(require_hr_write),
                 db: Session = Depends(get_db)):
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    if body.mode is not None and body.mode not in _WORK_MODES:
        raise HTTPException(400, "Work mode must be On-Site, Remote or Hybrid.")
    exempts = {col: getattr(body, col) for col in _EXEMPT_FIELDS.values() if getattr(body, col) is not None}
    # What really changes: a switch sent as it already stands is not a change.
    exempt_changes = {col: [bool(getattr(emp, col, 0)), bool(on)] for col, on in exempts.items()
                      if bool(getattr(emp, col, 0)) != bool(on)}
    if exempt_changes:
        # Nobody takes themselves off monitoring, day messages or time tracking
        # (Neil, 12/29/2026) - unless nobody else could set it, the dead end
        # own_pay.py allows for pay. Under Act As "yourself" is either person.
        import auth
        from own_pay import own_pay_locked
        if own_pay_locked(db, user, emp.work_email, min_level=auth._LEVELS["administrator"], module_id="hr",
                          exclude_level=auth._LEVELS["manager"]):
            raise HTTPException(403, OWN_EXEMPTIONS)
        from models import AuditLog
        db.add(AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                        user_role=str(user.get("role") or ""), action="Changed Time Clock exemptions",
                        resource_type="employee", resource_id=emp.id,
                        details=json.dumps({"employee": emp.work_email or "", "changes": exempt_changes})))
    for col, on in exempts.items():
        setattr(emp, col, 1 if on else 0)
    placing = not (body.mode is None and body.remote is None and body.work_site_id is None and body.work_site_ids is None)
    if not placing and exempts:
        # Only the exemptions changed: "Last changed by" stays about the work mode.
        emp.updated_at = datetime.now(timezone.utc).isoformat()
        db.commit(); db.refresh(emp)
        return _geofence_payload(emp, db)
    if not placing:
        raise HTTPException(400, "Personal work locations were retired - mark the person remote, "
                                 "or leave them on-site to punch from any company location.")
    if body.mode is not None:
        emp.work_remote = _WORK_MODES[body.mode]
    elif body.remote is not None:
        emp.work_remote = 1 if body.remote else 0
    if body.work_site_ids is not None or body.work_site_id is not None:
        ids = ([i.strip() for i in body.work_site_ids if (i or "").strip()] if body.work_site_ids is not None
               else ([body.work_site_id.strip()] if body.work_site_id.strip() else []))
        found = {s.id for s in db.query(HrWorkSite).filter(HrWorkSite.id.in_(ids)).all()} if ids else set()
        if any(i not in found for i in ids):
            raise HTTPException(404, "Location not found")
        _set_allowed_sites(emp, ids)
    emp.geofence_set_by = user["email"]
    emp.geofence_set_at = datetime.now(timezone.utc).isoformat()
    emp.updated_at = emp.geofence_set_at
    db.commit(); db.refresh(emp)
    return _geofence_payload(emp, db)


# ---------------------------------------------------------------------------
# HR Section B6 - inline status change with reason + effective date (audited)
# ---------------------------------------------------------------------------
class StatusChangeIn(BaseModel):
    status:        str
    reason:        Optional[str] = ""
    effectiveDate: Optional[str] = ""
    # Offboarding decisions captured on the status change (inactive/offboarded).
    # Nexus records the intent; the mailbox-permission / shared-conversion steps
    # themselves are done in the Exchange admin center (Graph has no coverage).
    #   {mailboxAction: 'delegate'|'share'|'remove'|'',
    #    delegateTo: ['a@x.com', …], exportRequested: bool, freeUpLicense: bool,
    #    handoverTo: 'b@x.com', handoverIncludeCompleted: bool}
    offboarding:   Optional[dict] = None


def _graph_set_signin(token: str, m365_id: str, enabled: bool) -> None:
    resp = httpx.patch(f"{_GRAPH}/users/{m365_id}",
                       headers={"Authorization": f"Bearer {token}"},
                       json={"accountEnabled": enabled}, timeout=20)
    if not resp.is_success:
        raise RuntimeError(f"sign-in toggle failed: {resp.text[:200]}")


def _graph_revoke_sessions(token: str, m365_id: str) -> None:
    """End every Microsoft 365 session the person already has (G3). Blocking
    sign-in only stops NEW sign-ins - Outlook and Teams on a phone keep their
    refresh tokens until those expire. Same app permission as the sign-in
    toggle (User.ReadWrite.All covers revokeSignInSessions)."""
    resp = httpx.post(f"{_GRAPH}/users/{m365_id}/revokeSignInSessions",
                      headers={"Authorization": f"Bearer {token}"}, timeout=20)
    if not resp.is_success:
        raise RuntimeError(f"session revoke failed: {resp.text[:200]}")


def leave_task_teams(db: Session, email: str) -> list:
    """Take a leaver off every Task Team roster (Charmi, 12/14/2026); the
    teams stay. Job role and Access Groups: leaver_cleanup.drop_access.
    Caller commits. Returns the team names."""
    from models import TaskTeam
    em = (email or "").strip().lower()
    if not em:
        return []
    teams = []
    for t in db.query(TaskTeam).order_by(TaskTeam.id).all():   # a JSON roster: filtered here
        members = list(t.member_emails or [])
        keep = [m for m in members if (m or "").strip().lower() != em]
        if len(keep) != len(members):
            t.member_emails = keep
            # A personal team is its creator's alone: never named on the record.
            teams.append(t.name if (t.approval_status or "approved") == "approved" else "A personal team")
    return sorted(teams)


def _graph_find_user(token: str, email: str) -> str:
    """The Entra id of the account whose sign-in name or primary mail is
    exactly `email`, else '' (Charmi, 12/14/2026: a leaver never linked to
    Microsoft 365 was offboarded with their account left open). An exact
    match only - never a name. Raises when Graph cannot be asked."""
    from urllib.parse import quote
    email = (email or "").strip().lower()
    if not email:
        return ""
    hdr = {"Authorization": f"Bearer {token}"}
    resp = httpx.get(f"{_GRAPH}/users/{quote(email)}?$select=id", headers=hdr, timeout=20)
    if resp.is_success:
        return resp.json().get("id") or ""
    if resp.status_code != 404:
        raise RuntimeError(f"account lookup failed: {resp.text[:200]}")
    safe = email.replace("'", "''")
    resp = httpx.get(f"{_GRAPH}/users", params={"$filter": f"mail eq '{safe}'", "$select": "id"},
                     headers=hdr, timeout=20)
    if not resp.is_success:
        raise RuntimeError(f"account lookup failed: {resp.text[:200]}")
    found = resp.json().get("value") or []
    return found[0].get("id", "") if len(found) == 1 else ""


def _link_m365_for_exit(db: Session, row) -> str:
    """Link a leaver with no M365 id to their Entra account by work email, so
    the sign-in block, session revoke and license steps below still run.
    Returns '' when linked or when there is simply no account, else the
    problem in words (kept on the exit)."""
    try:
        found = _graph_find_user(_graph_token(), row.work_email)
    except Exception as e:   # noqa: BLE001 - reported on the exit, never fails it
        return (f"Could not check Microsoft 365 for {row.work_email} "
                f"({str(getattr(e, 'detail', e))[:160]}) - block their sign-in in Entra")
    if not found:
        return ""
    taken = (db.query(NexusEmployee.id)
             .filter(func.lower(NexusEmployee.m365_id) == found.lower(), NexusEmployee.id != row.id).first())
    if taken is not None:
        return f"{row.work_email} is linked to another person's Microsoft 365 account in Nexus - check it in Entra"
    row.m365_id = found
    db.commit()
    return ""


def _graph_remove_all_licenses(token: str, m365_id: str) -> str:
    """Release the person's licenses back to the pool. Only DIRECTLY-assigned
    licenses can be removed per-user; a license that arrives via group
    membership (assignedByGroup) is refused by Graph's assignLicense and must
    be removed by taking the person out of the licensing group. We remove what
    we can and report the group-assigned ones clearly rather than erroring, so
    the toast tells the admin exactly what's left to do."""
    hdr = {"Authorization": f"Bearer {token}"}
    resp = httpx.get(f"{_GRAPH}/users/{m365_id}?$select=licenseAssignmentStates",
                     headers=hdr, timeout=20)
    if not resp.is_success:
        raise RuntimeError(f"license lookup failed: {resp.text[:200]}")
    states = resp.json().get("licenseAssignmentStates", []) or []
    direct = sorted({s["skuId"] for s in states if s.get("skuId") and not s.get("assignedByGroup")})
    group  = sorted({s["skuId"] for s in states if s.get("skuId") and s.get("assignedByGroup")})
    removed = 0
    if direct:
        up = httpx.post(f"{_GRAPH}/users/{m365_id}/assignLicense", headers=hdr,
                        json={"addLicenses": [], "removeLicenses": direct}, timeout=30)
        if not up.is_success:
            raise RuntimeError(f"license removal failed: {up.text[:200]}")
        removed = len(direct)
    if group:
        return (f"{removed} released" if removed else "0 released") + \
               f" · {len(group)} assigned via a group - remove them from the licensing group in M365"
    return f"{removed} released" if removed else "none to release"


def _graph_rename(token: str, m365_id: str, name: str) -> None:
    resp = httpx.patch(f"{_GRAPH}/users/{m365_id}", headers={"Authorization": f"Bearer {token}"},
                       json={"displayName": name}, timeout=20)
    if not resp.is_success:
        raise RuntimeError(f"rename failed: {resp.text[:200]}")


def _rename_back(m365_id: str, name: str) -> None:
    try:
        _graph_rename(_graph_token(), m365_id, name)
    except Exception as e:   # noqa: BLE001 - never blocks a hire
        print(f"[hr] {m365_id} not renamed back: {e}")


def left_name(emp: NexusEmployee) -> str:
    """What a leaver's Microsoft account is called: 'Z #Inactive First Last'."""
    return f"Z #Inactive {emp.first_name or ''} {emp.last_name or ''}".strip()


def _graph_mailbox_purpose(token: str, m365_id: str) -> str:
    """'shared' once IT has converted the mailbox, 'user' before. '' = Nexus is not
    allowed to ask (no MailboxSettings.Read), so HR's tick decides; 'unknown' =
    no answer this time, so nothing is released on it."""
    try:
        resp = httpx.get(f"{_GRAPH}/users/{m365_id}/mailboxSettings/userPurpose",
                         headers={"Authorization": f"Bearer {token}"}, timeout=20)
        if resp.status_code == 403:
            return ""
        return (str(resp.json().get("value") or "").lower() if resp.is_success else "") or "unknown"
    except (httpx.HTTPError, ValueError):
        return "unknown"


STILL_A_USER = ("Microsoft still has this as a person's mailbox. Convert it to a shared mailbox in Exchange first - "
                "releasing the license before that would delete their mail.")


def finish_shared_mailbox(db: Session, ev) -> bool:
    """Kept as a shared mailbox (Pranshu, 12/24/2026): once IT has converted it
    - Microsoft says so, or HR ticked the handover done and Microsoft cannot
    say - release the license and rename the account "Z #Inactive ...". Never
    before: without a license an unconverted mailbox is deleted. Only exits
    made since (`releaseWhenShared`), only once they have left, only where
    Nexus may write to Microsoft (production). The caller commits."""
    d = ev.inputs or {}
    off = d.get("offboarding") or {}
    if not off.get("releaseWhenShared") or d.get("mailbox_released_at") or ev.apply_status != "applied":
        return False
    import exit_statement as xs
    # Removed From Nexus while waiting: their license is still to be released.
    emp = (db.query(NexusEmployee).execution_options(include_deleted=True)
           .filter(NexusEmployee.id == ev.employee_id).first())
    if emp is None or emp.status != "offboarded" or not emp.m365_id or not _entra_writes_enabled():
        return False
    if (xs.exit_of(db, emp) or {}).get("eventId") != ev.id:      # an earlier exit of someone who came back and left again
        return False
    token = _graph_token()
    purpose = _graph_mailbox_purpose(token, emp.m365_id)
    if purpose != "shared" and (purpose or not d.get("mailbox_handover_done")):
        return False
    try:
        licenses = _graph_remove_all_licenses(token, emp.m365_id)
        _graph_rename(token, emp.m365_id, left_name(emp))
    except RuntimeError as e:
        if d.get("mailbox_release_error") != str(e)[:200]:
            ev.inputs = {**d, "mailbox_release_error": str(e)[:200]}
        return False
    ev.inputs = {**{k: v for k, v in d.items() if k != "mailbox_release_error"},
                 "mailbox_released_at": datetime.now(timezone.utc).isoformat(), "mailbox_released": licenses}
    # The checklist's License Removed step is this very job: ticked with it (12/28/2026).
    db.flush()
    xs.tick_step(db, emp, xs.LICENSE_STEP, True, "Nexus", "The mailbox is shared and the license was released")
    return True


OFFBOARD_ONLY = "Use Offboard to mark someone Left - it records the termination date and runs the leaver steps."


@router.post("/employees/{eid}/status")
def change_status(eid: str, body: StatusChangeIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    row = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not row:
        raise HTTPException(404, "Employee not found")
    _assert_scope(row, hr_scope(user, db))
    if body.status not in _STATUSES:
        raise HTTPException(400, f"status must be one of {_STATUSES}")
    # Who a People editor may act on (Neil, 12/29/2026, people_guard): a
    # status change blocks a Microsoft 365 sign-in and ends sessions, so never
    # someone above your tier, an Administrator or yourself - on a change and
    # on a re-run of the Microsoft steps alike.
    people_guard.refuse_above(db, user, row, "change the status of")
    # Staged has one door on this route too (People review, 12/29/2026), in
    # the profile save's own words (apply_profile_update).
    if body.status != (row.status or "") and "staged" in (body.status, row.status or ""):
        if (row.status or "") == "staged":
            raise HTTPException(409, STAGED_LEAVES)
        raise HTTPException(409, STAGED_ENTERS)
    # One way to leave (Neil, 11/03/2026): becoming Left happens ONLY through
    # Offboard (hr_life_events.send_separation -> apply_separation_now, today
    # or on the last day), which records the termination date and runs every
    # leaver step below exactly once. A person already Left may still come
    # here to re-run a mailbox / license step (did_change is False then).
    if body.status == "offboarded" and (row.status or "") != "offboarded":
        raise HTTPException(400, OFFBOARD_ONLY)
    if (body.offboarding or {}).get("exportRequested"):
        people_guard.refuse_acting(user, "A mailbox export")   # never through Act As (Neil, 12/29/2026)
        _assert_may_export(db, user, row)
    return _pay_view(apply_status_change(db, row, body, user["email"]), user, db)


def _assert_may_export(db: Session, user: dict, row: NexusEmployee) -> None:
    """Whose mailbox a People editor may export (People pass, 11/16/2026): an
    export hands over every message, so nobody below Super Administrator
    exports the mailbox of someone above their own tier, or of an
    Administrator / Super Administrator."""
    import auth
    mine = int(user.get("level", 0) or 0)
    if mine >= auth._LEVELS["owner"]:
        return
    theirs = auth.level_for((row.work_email or "").lower(), db)
    if theirs > mine or theirs >= auth._LEVELS["administrator"]:
        raise HTTPException(403, "Only a Super Administrator exports the mailbox of someone above your tier "
                                 "or of an Administrator.")


def _still_leaving(db: Session, employee_id: str) -> bool:
    """A mailbox export runs only while its person is Inactive or Left - a
    status set back to Active stops it (People pass, 11/16/2026: setting
    someone Inactive with an export and straight back to Active used to keep
    the export running on a working colleague)."""
    status = db.query(NexusEmployee.status).filter(NexusEmployee.id == employee_id).scalar()
    return (status or "") in ("inactive", "offboarded")


def apply_status_change(db: Session, row: NexusEmployee, body: StatusChangeIn, actor: str) -> dict:
    """The whole status change - the log entry, and for a leaver: items
    force-returned, tasks handed over, M365 sign-in blocked / sessions ended /
    licenses freed / mailbox export, Nexus sessions ended. Commits. Offboard
    (hr_life_events.apply_separation_now - now, or on the last day) is the
    ONLY caller that makes someone Left; the endpoint above refuses that and
    only changes the other statuses (or re-runs an M365 step on a leaver)."""
    now = datetime.now(timezone.utc).isoformat()
    did_change = body.status != row.status
    prev_status = row.status or ""
    # An offboarding always carries the termination date (Neil, Teams
    # 11/02/2026: "Make sure on offboarded people there is a termination
    # date"). The Offboard flow (hr_life_events) validates its last day
    # before it ever gets here; this is the backstop for any other caller.
    if did_change and body.status == "offboarded":
        eff = (body.effectiveDate or "").strip()[:10]
        try:
            datetime.strptime(eff, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(400, "Enter the termination date (their last day).")
    log = list(row.status_log or [])
    entry = None
    # Normalise the offboarding block independently of the status change so the
    # M365 actions can be (re-)run on someone already inactive/left - e.g. to
    # free a license that didn't release the first time.
    off = body.offboarding or {}
    off_block = None
    if (off.get("mailboxAction") or off.get("delegateTo") or off.get("exportRequested")
            or off.get("freeUpLicense") or off.get("handoverTo")):
        off_block = {
            "mailboxAction":   str(off.get("mailboxAction") or "").strip(),
            "delegateTo":      [e.strip().lower() for e in (off.get("delegateTo") if isinstance(off.get("delegateTo"), list) else [])
                                if isinstance(e, str) and e.strip()],
            "exportRequested": bool(off.get("exportRequested")),
            "freeUpLicense":   bool(off.get("freeUpLicense")),
            # Who inherits the person's task work, and whether their finished
            # tasks come along. Recorded on the log entry as the audit trail for
            # a bulk reassignment nobody gets a notification about.
            "handoverTo":      str(off.get("handoverTo") or "").strip().lower(),
            "handoverIncludeCompleted": bool(off.get("handoverIncludeCompleted")),
            "done":            False,   # flips true once an admin completes the M365 steps
        }
    if did_change:
        entry = {
            "from": row.status, "to": body.status, "reason": (body.reason or "").strip(),
            "effectiveDate": (body.effectiveDate or "").strip(), "by": actor, "at": now,
        }
        if off_block:
            entry["offboarding"] = off_block
        log.insert(0, entry)
    # Offboarding (-> Left) force-returns everything the person still holds in Item
    # Management. Items owns the transition; we stamp the counts on the log entry.
    items_returned = None
    teams_left = []
    cleared, access = {}, {}
    handover = None
    # What did not happen, in plain sentences (People review, 12/29/2026): a
    # leaver step that failed used to be printed to the server log and nowhere
    # else. Offboard flags each on the offboarding (apply_separation_now).
    problems = []
    # One guard for an address that still works here on another People record
    # (12/22/2026, widened People review 12/29/2026): every step below that is
    # keyed on the email - items, shifts, tasks, logins, phones, teams, access,
    # Nexus sessions, the Microsoft account found by the address - would land
    # on the person still using it. This record becomes Left; theirs is not
    # touched, and the result says so.
    import leaver_cleanup
    leaving = did_change and body.status == "offboarded" and bool(row.work_email)
    still_here = leaving and leaver_cleanup.works_elsewhere(db, row)
    if still_here:
        problems.append(f"{row.work_email} still works on another record in People, so their items, shifts, "
                        "tasks, logins, access and Nexus sessions were left as they are")
    if leaving and not still_here:
        from routers.items import force_return_person
        items_returned = force_return_person(db, row.work_email, actor)
        if entry is not None and (items_returned.get("checkouts") or items_returned.get("assignments")):
            entry["itemsReturned"] = {k: items_returned.get(k, 0) for k in ("checkouts", "assignments")}
        if entry is not None and items_returned.get("returnPending"):
            # Still out with them (Neil, 11/14/2026): Received / Lost on the exit.
            entry["itemsReturnPending"] = int(items_returned["returnPending"])
        # Their shifts AFTER THE LAST DAY leave the schedule in the same
        # session (shift_offboard.py, Oct 15 2026) - never a reason to fail
        # the offboarding. Its own savepoint, so a database error in it does
        # not take the rest of the offboarding with it.
        try:
            import shift_offboard
            with db.begin_nested():
                shifts_removed = shift_offboard.remove_future_shifts(db, row.work_email, actor,
                                                                     last_day=(body.effectiveDate or "").strip()[:10])
            if entry is not None and (shifts_removed["pendingDelete"] or shifts_removed["deleted"]):
                entry["shiftsRemoved"] = shifts_removed
        except Exception as e:   # noqa: BLE001 - the offboarding goes on
            problems.append("Their future shifts were not removed from the schedule - take them off in Shifts")
            print(f"[hr] future shifts not removed for {row.id}: {e}")
    if leaving:
        # Task work moves at the same moment equipment does, in this same
        # session, so a half-completed offboarding can't leave tasks assigned to
        # someone who no longer exists.
        #
        # This runs on EVERY offboarding now, not only when the form named
        # someone: an empty picker means "you pick", not "skip" - the work goes
        # to their supervisor, or to the fallback address if they have none
        # (Sagar, Sept 2 2026). See task_projects.resolve_handover_target.
        from routers.task_projects import handover_person, resolve_handover_target
        to_email = resolve_handover_target(db, row.work_email,
                                           (off_block or {}).get("handoverTo", ""))
        if to_email and not still_here:
            handover = handover_person(db, row.work_email, to_email,
                                       include_completed=bool((off_block or {}).get("handoverIncludeCompleted")),
                                       actor=actor)
            if entry is not None and (handover["reassigned"] or handover["projectsTransferred"]):
                entry["taskHandover"] = handover
    if leaving and not still_here:
        # Credential Vault (Oct 14 2026): the company credentials they own go to
        # the same person their tasks went to, they stop being a backup owner,
        # and the shared access they held ends now; every login they could open
        # is due for a new password (12/01/2026). Their Personal Vault is not
        # touched - nobody else may read it. See credvault.handover_person.
        try:
            from routers.credvault import handover_person as vault_handover
            with db.begin_nested():
                vault = vault_handover(db, row.work_email, to_email, actor=actor)
            if entry is not None and any(vault[k] for k in ("credentials", "backups", "grants", "requests", "toChange", "outside")):
                entry["vaultHandover"] = vault
        except Exception as e:   # noqa: BLE001 - the vault is the least of the three handovers
            problems.append("The shared logins they held were not handed over - move them in Passwords")
            print(f"[hr] credential vault handover skipped for {row.work_email}: {e}")
        # Their phones stop getting the bell (push.py): a leaver's devices
        # are no place for company notices any more.
        from models import NexusPushSubscription
        (db.query(NexusPushSubscription)
         .filter(func.lower(NexusPushSubscription.email) == row.work_email.strip().lower())
         .delete(synchronize_session=False))
        # Off every Task Team (Charmi, 12/14/2026); the names stay on this
        # status entry so a rehire can be put back by hand.
        teams_left = leave_task_teams(db, row.work_email)
        if entry is not None and teams_left:
            entry["teamsLeft"] = teams_left
        # Projects, shift teams, portfolios, followed tasks, Egnyte sign-in
        # (Pranshu, 12/22/2026). Its own savepoint: the offboarding goes on.
        try:
            with db.begin_nested():
                cleared = leaver_cleanup.clear(db, row.work_email, to_email)
            if entry is not None and any(cleared.values()):
                entry["cleared"] = cleared
        except Exception as e:   # noqa: BLE001
            problems.append("They were not taken off their projects, shift teams and followed tasks - "
                            "take them off by hand")
            print(f"[hr] leaver clean-up skipped for {row.id}: {e}")
        # Job role and Access Groups (Pranshu, 12/22/2026). A failure is said
        # on the exit (apply_separation_now), never passed over.
        try:
            with db.begin_nested():
                access = leaver_cleanup.drop_access(db, row, actor)
            if entry is not None and access:
                entry["access"] = access
        except Exception as e:   # noqa: BLE001
            access = {"error": True}
            print(f"[hr] access not removed for {row.id}: {e}")
    row.status = body.status
    row.status_log = log
    row.updated_at = now
    if entry is not None:
        workflows.emit(db, "employee.status_changed", subject=row, actor=actor,
                       changes={"status": (entry["from"], entry["to"])},
                       extra={"reason": entry["reason"], "effectiveDate": entry["effectiveDate"]})
    db.commit()
    db.refresh(row)

    # Perform the M365 actions Graph *can* do. Mailbox delegation / shared-mailbox
    # conversion are NOT here - Graph has no coverage (Exchange PowerShell only);
    # the UI surfaces those as guided admin-center steps.
    m365 = None
    link_problem = ""
    wants_m365 = bool(off_block) and body.status in ("inactive", "offboarded")
    # Dev and production share ONE Microsoft tenant (_entra_writes_enabled):
    # blocking a sign-in, ending sessions, releasing a license or exporting a
    # mailbox from the dev site did it to the real person (People review,
    # 12/29/2026). Where this site may not write, Microsoft is not touched and
    # the result says so.
    entra = _entra_writes_enabled()
    if wants_m365 and not entra:
        m365 = {"skipped": M365_NOT_FROM_HERE}
    elif wants_m365 and not row.m365_id and still_here:
        # The account at the address is the other record's: never linked here.
        m365 = {"skipped": f"{row.work_email} still works on another record in People - "
                           "Microsoft 365 was not changed."}
    elif wants_m365 and not row.m365_id and row.work_email:
        link_problem = _link_m365_for_exit(db, row)
    # Run the mailbox/license actions whenever an offboarding block is present
    # and the person is inactive/left - not only on the transition - so an admin
    # can re-open a Left employee and (re-)free their license.
    if m365 is None and row.m365_id and wants_m365:
        m365 = {}
        try:
            token = _graph_token()
            if off_block["mailboxAction"] in ("remove", "share"):
                _graph_set_signin(token, row.m365_id, False)
                m365["signIn"] = "blocked"
                # Its own try: a failed revoke must not skip the license and
                # export steps below - it is reported, and IT can press Revoke
                # Sessions in the Entra admin center.
                try:
                    _graph_revoke_sessions(token, row.m365_id)
                    m365["sessions"] = "ended"
                except Exception as e:
                    m365["sessions"] = f"not ended ({str(e)[:120]}) - press Revoke Sessions in Entra"
                    problems.append("Their Microsoft 365 sessions were not ended - press Revoke Sessions in Entra")
            if off_block["mailboxAction"] == "remove" and body.status == "offboarded":
                try:      # the same name a kept mailbox gets once it is converted
                    _graph_rename(token, row.m365_id, left_name(row))
                except Exception as e:   # noqa: BLE001 - said, never a reason to stop
                    m365["name"] = f"not renamed ({str(e)[:120]})"
                    problems.append(f'Their Microsoft 365 account was not renamed "{left_name(row)}" - '
                                    "rename it in Entra")
            # Mailbox order (Neil, 11/14/2026): with an export asked for, the
            # license stays until the export has finished - releasing it first
            # deletes the mailbox the export is still reading. The export
            # thread releases it once done; a failed export keeps it and says
            # so on the exit (_after_export).
            wait_for_export = bool(off_block.get("exportRequested") and off_block.get("freeUpLicense"))
            if off_block.get("freeUpLicense") and not wait_for_export:
                m365["licenses"] = _graph_remove_all_licenses(token, row.m365_id)
                if "assigned via a group" in m365["licenses"]:
                    problems.append("Microsoft 365 licenses that come from a group could not be removed - "
                                    "take them out of the licensing group in Microsoft 365")
            if off_block.get("exportRequested"):
                job = HrMailboxExport(id=str(uuid.uuid4()), employee_id=row.id, requested_by=actor,
                                      status="pending", created_at=now, updated_at=now)
                db.add(job)
                # The same audit row as the Export Mailbox button (People pass,
                # 11/16/2026) - this path used to start one with none.
                _audit_mailbox(db, {"email": actor, "role": ""}, row, "Started a mailbox export")
                db.commit()
                threading.Thread(target=_run_mailbox_export, args=(job.id, row.m365_id),
                                 kwargs={"release_license": wait_for_export}, daemon=True).start()
                m365["export"] = job.id
                if wait_for_export:
                    m365["licenses"] = "released once the mailbox export finishes"
        except Exception as e:
            m365["error"] = str(getattr(e, "detail", e))[:200]
    elif m365 is None and not row.m365_id and wants_m365:
        # Not an error when Microsoft has no account for them (a contractor on
        # an outside email): there is nothing to block. A lookup that failed is.
        m365 = ({"error": link_problem} if link_problem else
                {"none": f"No Microsoft 365 account uses {row.work_email or 'their email'} - nothing to block"})
    # A leaver's open Nexus tabs and phones are logged out now, not at the next
    # token refresh (up to an hour). Runs with or without an M365 link.
    if leaving and not still_here:
        try:
            import bff_session
            dropped = bff_session.revoke_sessions(db, row.work_email)
            if m365 is None:
                m365 = {}
            m365["nexusSessions"] = dropped
        except Exception as e:
            db.rollback()   # everything above is committed; the answer below reads on a clean session
            problems.append("Their open Nexus sessions could not be ended now - they end at the next "
                            "sign-in check, within the hour")
            print(f"[hr] Nexus session revoke failed for {row.id}: {e}")
    # Leaving shuts the door at the next request, coming back opens it - not
    # a minute later (auth._external_record keeps its answer for 60 seconds).
    if did_change and row.work_email and "offboarded" in (body.status, prev_status):
        import auth
        auth.invalidate_external_cache(row.work_email)
        leaver_cleanup.forget([row.work_email])
    if did_change and row.m365_id and body.status in ("active", "onboarding") \
            and prev_status in ("inactive", "offboarded"):
        # Coming back from inactive/left - restore sign-in (best-effort). Only
        # then: Staged / Onboarding -> Active must not undo a sign-in block IT
        # set in Entra (People review, 11/11/2026). A failure is said (People
        # review, 12/29/2026): it used to pass in silence, and the person came
        # back to an account they could not sign in to.
        if not entra:
            m365 = {"skipped": M365_NOT_FROM_HERE}
        else:
            try:
                _graph_set_signin(_graph_token(), row.m365_id, True)
                m365 = {"signIn": "re-enabled"}
            except Exception as e:
                m365 = {"signIn": f"not re-enabled ({str(getattr(e, 'detail', e))[:120]})"}
                problems.append("Their Microsoft 365 sign-in was not turned back on - enable it in Entra")
            if prev_status == "offboarded" and "re-enabled" == m365.get("signIn"):
                try:
                    _graph_rename(_graph_token(), row.m365_id, f"{row.first_name} {row.last_name or ''}".strip())
                except Exception as e:
                    m365["name"] = f"not renamed ({str(getattr(e, 'detail', e))[:120]})"
                    problems.append("Their Microsoft 365 account still carries its \"Z #Inactive\" name - "
                                    "rename it in Entra")
    # Left: their Egnyte folder goes to its bucket's #Inactive; back from Left,
    # out again (Charmi / Neil call, 12/18/2026). Committed above; a thread.
    if did_change and "offboarded" in (body.status, prev_status):
        import egnyte_wiring
        egnyte_wiring.place_folder_later(row.id)

    return {**_serialize(row, db=db), "m365": m365, "items": items_returned, "handover": handover,
            "teamsLeft": teams_left, "cleared": cleared, "access": access,
            "problems": problems, "stillHere": bool(still_here)}


# What a status change answers where this site may not write to Microsoft 365
# (dev and localhost - _entra_writes_enabled): nothing was blocked, ended,
# released or exported, and the screen and the offboarding can say so.
M365_NOT_FROM_HERE = "Microsoft 365 is not changed from this site."


# ---------------------------------------------------------------------------
# Mailbox export - zip every message (.eml) from a person's Entra mailbox.
# Needs the tenant-wide Mail.Read application permission (admin consent); without
# it Graph returns 401/403 and the job is marked with a clear message. Runs in a
# background thread so a large mailbox doesn't block the request.
# ---------------------------------------------------------------------------
import threading
import tempfile
import zipfile
from database import SessionLocal
from models import HrMailboxExport

_EXPORT_BUCKET  = _DOC_BUCKET       # private hr-docs bucket, signed-URL download
_EXPORT_MSG_CAP = 20000             # safety ceiling for very large mailboxes


def _ser_export(j: HrMailboxExport) -> dict:
    return {
        "id": j.id, "employeeId": j.employee_id, "status": j.status, "message": j.message,
        "count": j.count, "total": j.total, "hasFile": bool(j.storage_path),
        "createdAt": j.created_at, "updatedAt": j.updated_at,
    }


def _clean_part(s: str, n: int) -> str:
    """Filesystem-safe but human-readable: keep spaces, drop only illegal chars."""
    s = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", s or "")
    s = re.sub(r"\s+", " ", s).strip()
    return s[:n].strip()


def _export_filename(m: dict, used: set) -> str:
    """`<date> - <sender> - <subject>.eml`, deduped. Uses the sender's display
    name (falls back to their address, then to the first recipient for sent mail)."""
    ts = (m.get("receivedDateTime") or "")[:10] or "nodate"
    frm = ((m.get("from") or {}).get("emailAddress")) or {}
    who = frm.get("name") or frm.get("address")
    if not who:
        rcpts = m.get("toRecipients") or []
        first = (rcpts[0].get("emailAddress") if rcpts else {}) or {}
        who = ("to " + (first.get("name") or first.get("address"))) if (first.get("name") or first.get("address")) else "unknown"
    who = _clean_part(who, 40) or "unknown"
    subj = _clean_part(m.get("subject") or "no subject", 70) or "no subject"
    base = f"{ts} - {who} - {subj}"
    name = f"{base}.eml"
    i = 2
    while name in used:
        name = f"{base} ({i}).eml"
        i += 1
    used.add(name)
    return name


def _after_export(job_id: str, m365_id: str, ok: bool, why: str = "") -> None:
    """The license waits for the export (Neil, 11/14/2026): once the export
    is done it is released; a failed export keeps it, and the exit says
    "Mailbox export failed - license kept" for HR. So does one that finished
    with messages missing (`ok` with a `why`; People review, 12/29/2026):
    without its license the mailbox is deleted, and those messages with it.
    Its own session, on the export's own thread - never the event loop."""
    db = SessionLocal()
    try:
        job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == job.employee_id).first() if job else None
        if emp is None:
            return
        import exit_statement
        if ok and why:
            exit_statement.flag_for_email(db, emp.work_email, "mailbox_export_failed", f"{why} - license kept")
        elif ok and not _entra_writes_enabled():
            # Only production releases a license (apply_status_change starts
            # no export from another site; this is the backstop).
            exit_statement.flag_for_email(db, emp.work_email, "m365_issue",
                                          f"Mailbox exported, but the license was not released: {M365_NOT_FROM_HERE}")
        elif ok:
            try:
                got = _graph_remove_all_licenses(_graph_token(), m365_id)
                exit_statement.record_for_email(db, emp.work_email, job.requested_by, "license_released",
                                                f"Mailbox exported, then the license was released ({got})")
            except Exception as e:   # noqa: BLE001 - said on the exit, never silent
                exit_statement.flag_for_email(db, emp.work_email, "m365_issue",
                                              f"Mailbox exported, but the license was not released: {str(e)[:160]}")
        else:
            exit_statement.flag_for_email(db, emp.work_email, "mailbox_export_failed",
                                          "Mailbox export failed - license kept"
                                          + (f" ({why[:160]})" if why else ""))
        db.commit()
    except Exception as e:   # noqa: BLE001
        print(f"[hr] after-export step failed for {job_id}: {e}")
    finally:
        db.close()


def _run_mailbox_export(job_id: str, m365_id: str, release_license: bool = False) -> None:
    """The export; with `release_license` the license is released only once
    it has finished (or kept when it failed) - _after_export."""
    ok, why = False, "it stopped before it finished"
    try:
        ok, why = _export_mailbox(job_id, m365_id)
    finally:
        if release_license:
            _after_export(job_id, m365_id, ok, why)


def _export_mailbox(job_id: str, m365_id: str) -> tuple:
    """(finished, why not). Finished WITH a reason = the file is there but
    messages are missing from it - it stopped at the cap, or Microsoft would
    not hand some over - so the caller keeps the license (_after_export)."""
    db = SessionLocal()
    tmp_path = None
    try:
        job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
        if not job:
            return False, "the export job is gone"
        stopped = "Stopped: this person is no longer Inactive or Left, so their mailbox was not exported."
        if not _still_leaving(db, job.employee_id):
            raise RuntimeError(stopped)
        job.status = "running"; job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
        headers = {"Authorization": f"Bearer {_graph_token()}"}

        def graph_get(url: str, **kw) -> httpx.Response:
            """One Graph read that survives a long export (People review,
            11/11/2026): an expired token is renewed once (an app token lasts
            about an hour, a big mailbox takes longer), and a throttle (429) or
            a server error is retried with backoff - Retry-After when Graph
            gives it - before the answer is taken as it is."""
            renewed, extra = False, kw.get("extra_headers") or {}
            for attempt in range(5):
                try:
                    r = httpx.get(url, headers={**headers, **extra}, timeout=60)
                except httpx.HTTPError:
                    if attempt == 4:
                        raise
                    time.sleep(2 ** attempt)
                    continue
                if r.status_code == 401 and not renewed:
                    headers["Authorization"] = f"Bearer {_graph_token()}"
                    renewed = True
                    continue
                if r.status_code == 429 or r.status_code >= 500:
                    if attempt == 4:
                        return r
                    wait = r.headers.get("Retry-After", "")
                    time.sleep(min(int(wait), 60) if wait.isdigit() else 2 ** attempt)
                    continue
                return r
            return r

        # Total up front so the UI can show a real progress bar (best-effort - a
        # 401/403 here means Mail.Read isn't consented; the message loop reports it).
        try:
            cr = graph_get(f"{_GRAPH}/users/{m365_id}/messages/$count", extra_headers={"ConsistencyLevel": "eventual"})
            if cr.is_success and cr.text.strip().isdigit():
                job.total = min(int(cr.text.strip()), _EXPORT_MSG_CAP)
                job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
        except Exception:
            pass
        tf = tempfile.NamedTemporaryFile(suffix=".zip", delete=False); tf.close(); tmp_path = tf.name
        count = 0
        beat = time.time()   # the last sign of life written to the job (fail_stale_mailbox_exports)
        skipped = []   # messages Graph would not hand over, even after retries - listed, never silent
        capped = False
        used = set()   # keep zip entry names unique + readable
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            url = f"{_GRAPH}/users/{m365_id}/messages?$select=id,subject,receivedDateTime,from,toRecipients&$top=100"
            while url:
                if count >= _EXPORT_MSG_CAP:
                    capped = True
                    break
                if not _still_leaving(db, job.employee_id):   # re-checked every page of 100
                    raise RuntimeError(stopped)
                r = graph_get(url)
                if r.status_code in (401, 403):
                    raise RuntimeError("Graph denied mailbox read - grant the Mail.Read application permission and admin consent.")
                if not r.is_success:
                    raise RuntimeError(f"Graph error: {r.text[:200]}")
                data = r.json()
                for m in data.get("value", []):
                    mid = m.get("id")
                    if not mid:
                        continue
                    if count >= _EXPORT_MSG_CAP:
                        capped = True
                        break
                    if time.time() - beat > 300:
                        # Still alive while Microsoft throttles: progress alone is
                        # written every 25 messages, which can be a long while.
                        job.count = count; job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
                        beat = time.time()
                    try:
                        mime = graph_get(f"{_GRAPH}/users/{m365_id}/messages/{mid}/$value")
                    except httpx.HTTPError as e:
                        mime = None
                        why = type(e).__name__
                    if mime is None or not mime.is_success:
                        skipped.append(f"{m.get('receivedDateTime') or ''}\t{(m.get('subject') or '(no subject)')[:200]}"
                                       f"\t{why if mime is None else mime.status_code}")
                        continue
                    zf.writestr(_export_filename(m, used), mime.content)
                    count += 1
                    # Publish progress every 25 messages so pollers see live movement.
                    if count % 25 == 0:
                        job.count = count; job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
                if capped:
                    break
                url = data.get("@odata.nextLink")
            if skipped:
                zf.writestr("SKIPPED.txt", "Messages Microsoft 365 would not hand over (received, subject, reason):\n"
                            + "\n".join(skipped) + "\n")
        if not _still_leaving(db, job.employee_id):   # never store a working colleague's mail
            raise RuntimeError(stopped)
        path = f"exports/{job.employee_id}/{job_id}.zip"
        size = os.path.getsize(tmp_path)

        def chunks():
            # Streamed from disk, never read whole into the API's memory.
            with open(tmp_path, "rb") as fh:
                while True:
                    block = fh.read(1 << 20)
                    if not block:
                        return
                    yield block

        up = httpx.post(
            f"{_SUPABASE_URL}/storage/v1/object/{_EXPORT_BUCKET}/{path}",
            headers={**_storage_headers(), "Content-Type": "application/zip", "x-upsert": "true",
                     "Content-Length": str(size)},
            content=chunks(), timeout=600,
        )
        if not up.is_success:
            raise RuntimeError(f"Upload failed: {up.text[:200]}")
        job.storage_path = path; job.count = count; job.status = "done"
        # The message says what is NOT in the file too - an export is offboarding evidence.
        parts = [f"{count} message{'s' if count != 1 else ''} exported"]
        if skipped:
            parts.append(f"{len(skipped)} could not be read (listed in SKIPPED.txt)")
        if capped:
            parts.append(f"stopped at the {_EXPORT_MSG_CAP:,}-message limit")
        job.message = "; ".join(parts)
        job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
        missing = []
        if capped:
            missing.append(f"Mailbox export stopped at the {_EXPORT_MSG_CAP:,}-message limit")
        if skipped:
            missing.append(f"{len(skipped)} message{'s' if len(skipped) != 1 else ''} could not be read")
        return True, " and ".join(missing)
    except Exception as e:
        try:
            job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
            if job:
                job.status = "error"; job.message = str(e)[:300]
                job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
        except Exception:
            pass
        return False, str(e)[:300]
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except Exception:
                pass
        db.close()


def _audit_mailbox(db: Session, user: dict, emp: NexusEmployee, action: str) -> None:
    from models import AuditLog
    db.add(AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                    user_role=str(user.get("role") or ""), action=action,
                    resource_type="employee", resource_id=emp.id,
                    details=json.dumps({"employee": emp.work_email or ""})))


# A job still pending or running this long after its last sign of life has
# lost whatever carried it: the export runs on a thread, and a deploy restarts
# the worker under it. A running export writes its progress every 25 messages.
_EXPORT_STALE_SEC = 1800
EXPORT_INTERRUPTED = "The export was interrupted - start it again"


def _export_live(job: HrMailboxExport) -> bool:
    return (job.status or "") in ("pending", "running")


def fail_stale_mailbox_exports(db: Session, jobs: Optional[list] = None) -> int:
    """Mark the exports nothing will ever finish as failed (People review,
    12/29/2026): one cut off by a restart read "pending" / "running" for good.
    Its license is kept - nothing here releases one - and the offboarding says
    so, as for any failed export. `jobs` = the ones a route already holds
    (no extra read); none given = every live job, for a start-up pass.
    Commits when it changed something. Returns how many it failed."""
    if jobs is None:
        jobs = db.query(HrMailboxExport).filter(HrMailboxExport.status.in_(("pending", "running"))).all()
    now = datetime.now(timezone.utc)
    failed = 0
    for job in jobs:
        if job is None or not _export_live(job):
            continue
        try:
            age = (now - datetime.fromisoformat(job.updated_at or job.created_at or "")).total_seconds()
        except (TypeError, ValueError):
            continue
        if age < _EXPORT_STALE_SEC:
            continue
        job.status, job.message, job.updated_at = "error", EXPORT_INTERRUPTED, now.isoformat()
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == job.employee_id).first()
        if emp is not None:
            import exit_statement
            exit_statement.flag(db, emp, "mailbox_export_failed",
                                f"Mailbox export failed - license kept ({EXPORT_INTERRUPTED})")
        failed += 1
    if failed:
        db.commit()
    return failed


@router.post("/employees/{eid}/mailbox-export")
def start_mailbox_export(eid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "A mailbox export")   # never through Act As (Neil, 12/29/2026)
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    if not emp.m365_id:
        raise HTTPException(400, "No linked M365 account to export from")
    # A mailbox export belongs to offboarding only (Neil, Oct 22 2026) - the
    # screens start it from Offboard / Change Status; this route re-runs one
    # for someone already Inactive or Left, never for a working colleague.
    if (emp.status or "") not in ("inactive", "offboarded"):
        raise HTTPException(409, "A mailbox export is part of offboarding - offboard this person or set them "
                                 "to Inactive first.")
    _assert_may_export(db, user, emp)
    # The mailbox is the real person's on every site (one Microsoft tenant):
    # only production reads it out (People review, 12/29/2026).
    if not _entra_writes_enabled():
        raise HTTPException(409, "A mailbox is exported from the production site only - "
                                 "this site does not read real mailboxes.")
    # One export at a time per person (People review, 12/29/2026): a second
    # press while one is on its way gets that one back. One that died is
    # failed first, so it never blocks a new start.
    live = (db.query(HrMailboxExport)
            .filter(HrMailboxExport.employee_id == eid, HrMailboxExport.status.in_(("pending", "running")))
            .order_by(HrMailboxExport.created_at.desc()).all())
    fail_stale_mailbox_exports(db, live)
    running = next((j for j in live if _export_live(j)), None)
    if running is not None:
        return _ser_export(running)
    now = datetime.now(timezone.utc).isoformat()
    job = HrMailboxExport(id=str(uuid.uuid4()), employee_id=eid, requested_by=user["email"],
                          status="pending", created_at=now, updated_at=now)
    db.add(job)
    _audit_mailbox(db, user, emp, "Started a mailbox export")
    db.commit(); db.refresh(job)
    threading.Thread(target=_run_mailbox_export, args=(job.id, emp.m365_id), daemon=True).start()
    return _ser_export(job)


@router.get("/employees/{eid}/mailbox-export")
def latest_mailbox_export(eid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    _assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == eid).first(), hr_scope(user, db))
    job = (db.query(HrMailboxExport).filter(HrMailboxExport.employee_id == eid)
           .order_by(HrMailboxExport.created_at.desc()).first())
    fail_stale_mailbox_exports(db, [job])   # one a restart cut off is said as failed on the next look
    return _ser_export(job) if job else None


@router.get("/mailbox-exports/{job_id}")
def mailbox_export_status(job_id: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
    if not job:
        raise HTTPException(404, "Export not found")
    _assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == job.employee_id).first(), hr_scope(user, db))
    fail_stale_mailbox_exports(db, [job])
    return _ser_export(job)


@router.get("/mailbox-exports/{job_id}/url")
def mailbox_export_url(job_id: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """The download hands over every message, so it is the export's own rule
    (Neil, 12/29/2026): a People editor, never through Act As, never the
    mailbox of someone above your tier or of an Administrator. Reading how an
    export is going stays open to a viewer - it carries progress only."""
    people_guard.refuse_acting(user, "A mailbox export")
    job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
    if not job or not job.storage_path:
        raise HTTPException(404, "No export file yet")
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == job.employee_id).first()
    _assert_scope(emp, hr_scope(user, db))
    import auth
    if emp is not None:
        _assert_may_export(db, user, emp)
    elif int(user.get("level", 0) or 0) < auth._LEVELS["owner"]:
        # Removed from Nexus: their tier can no longer be read, so only a
        # Super Administrator opens what is left of their mailbox.
        raise HTTPException(404, "No export file yet")
    resp = httpx.post(
        f"{_SUPABASE_URL}/storage/v1/object/sign/{_EXPORT_BUCKET}/{job.storage_path}",
        headers=_storage_headers(), json={"expiresIn": 300}, timeout=15,
    )
    if not resp.is_success:
        # 424, not 502 (People review, 12/29/2026) - see push_to_entra.
        raise HTTPException(424, f"Could not sign URL: {resp.text[:200]}")
    if emp is not None:   # every open of someone's whole mailbox is on the record
        _audit_mailbox(db, user, emp, "Downloaded a mailbox export")
        db.commit()
    return {"url": f"{_SUPABASE_URL}/storage/v1{resp.json()['signedURL']}", "expiresIn": 300}
