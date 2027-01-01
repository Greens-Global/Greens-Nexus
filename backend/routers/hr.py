import json
import re
import time  # noqa: F401 - tests hold its clock through routers.hr
import uuid
import httpx
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, Request
from sqlalchemy import or_
from sqlalchemy.orm import Session
from pydantic import BaseModel
from typing import Optional
from database import SessionLocal, get_db
import people_guard
import person_phones
import person_secrets
import workflows
from notify_company import notification_company
from auth import require_module_grant, require_owner, hr_scope, is_team_scope, get_current_user, hr_team_limited, admits_blank
from routers.stepup import require_stepup
from models import NexusEmployee, HrRemovedIdentity
from phone_format import standard as standard_phone
from models import HrLeaveRequest, HrLeaveBalance, NexusNotification
from typing import List
from models import HrEntity, HrWorkSite
from holiday_sources import (_GOOGLE_HOLIDAY_CALENDARS, _fetch_google_holidays,  # noqa: E402,F401
                             _fetch_nager_holidays)
import threading
from models import HrMailboxExport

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
        # The document number the same way: a National ID can be the document (01/01/2027).
        "compliance":     person_secrets.compliance_out(e.compliance),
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
    """PAN (India) is stored uppercased and only in its printed form; the
    document number is stored sealed (person_secrets)."""
    c = dict(c or {})
    if c.get("docNumber"):
        c["docNumber"] = person_secrets.seal(c["docNumber"])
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
        compliance=_norm_compliance(person_secrets.compliance_in({}, body.compliance or {})),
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
COMES_BACK = ("Use Change Status to bring back someone who left - it turns their Microsoft 365 sign-in "
              "back on.")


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
    # Change Status's own two rules (People review, 01/01/2027): this save used
    # to go round them. Never the status of someone above your tier, an
    # Administrator or yourself; and someone who left comes back through Change
    # Status, which turns their Microsoft 365 sign-in back on.
    if to_status is not None and to_status != (row.status or ""):
        people_guard.refuse_above(db, user, row, "change the status of")
        if (row.status or "") == "offboarded":
            raise HTTPException(400, COMES_BACK)
    first_name = fields.get("first_name")
    if first_name is not None and not first_name.strip():
        raise HTTPException(400, "first_name cannot be empty")
    _check_identity_fields(db, row, fields, scope)
    held_email = (row.work_email or "").strip().lower()
    if held_email and fields.get("work_email") is not None and fields["work_email"].strip().lower() != held_email:
        people_guard.refuse_email_change(db, user, row)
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
    if isinstance(fields.get("compliance"), dict):
        fields = {**fields, "compliance": person_secrets.compliance_in(row.compliance, fields["compliance"])}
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
        q = _scoped(q.join(NexusEmployee, NexusEmployee.id == HrLeaveRequest.employee_id), scope)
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
from models import HrDocument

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
    people_guard.refuse_acting(user, "Ask HR")
    scope = hr_scope(user, db)
    q = db.query(HrSelfRequest)
    if scope is not None:
        q = _scoped(q.join(NexusEmployee, func.lower(NexusEmployee.work_email)
                           == func.lower(HrSelfRequest.employee_email)), scope)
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
    people_guard.refuse_acting(user, "Ask HR")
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


def open_account_again(emp_id: str) -> None:
    """A former employee was hired again: what Change Status does for someone
    coming back (apply_status_change) - their Microsoft 365 sign-in on and their
    own name on the account. Offboard blocked it, and the hire only renamed it,
    so they stayed locked out (People review, 01/01/2027). HR is told what did
    not happen. A thread's whole body, once the hire is saved."""
    db = SessionLocal()
    try:
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == emp_id).first()
        if emp is None or emp.status == "offboarded":
            return
        import auth
        auth.invalidate_external_cache(emp.work_email or "")     # Nexus lets them in now, not a minute later
        if not emp.m365_id or not _entra_writes_enabled():
            return
        name, undone = f"{emp.first_name} {emp.last_name or ''}".strip(), []
        for what, call in (("their sign-in was not turned back on", lambda t: _graph_set_signin(t, emp.m365_id, True)),
                           ("their account was not renamed", lambda t: _graph_rename(t, emp.m365_id, name))):
            try:
                call(_graph_token())
            except Exception as e:   # noqa: BLE001 - said to HR below
                undone.append(what)
                print(f"[hr] rehire {emp_id}: {what}: {str(getattr(e, 'detail', e))[:160]}")
        if undone:
            import hr_access
            for to in hr_access.hr_contacts(db, emp.company or ""):
                _hr_notify(db, to, "Microsoft 365 Needs a Hand",
                           f"{name} was hired again, but {' and '.join(undone)} - fix it in the Microsoft "
                           "admin center before they start.", ref_id=emp.id,
                           action={"view": "hr", "sub": f"hr-p:{emp.id}"})
            db.commit()
    finally:
        db.close()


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
    import leaver_cleanup
    if leaver_cleanup.account_in_use(db, emp):      # someone still works on that account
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
    elif wants_m365 and leaver_cleanup.account_in_use(db, row):
        # The account is the other record's, linked here or not: never blocked,
        # renamed or released for this one. Asked on a re-run too, not only
        # while they become Left (People review, 01/01/2027).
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


# ── The rest of People's routes (12/30/2026: this file was 8,000 lines) ───────
# Each file adds its routes to `router` above; its names stay readable here, so
# everything keeps importing from routers.hr. They come last: they read this file.
from routers.hr_microsoft import (  # noqa: E402,F401
    _AZ_TENANT, _AZ_CLIENT, _AZ_SECRET, _GRAPH, _entra_writes_enabled, _ENTRA_WRITES_OFF_MSG,
    _graph_token, _EMPLOYEE_TYPE_LABEL, ENTRA_MAPPED_FIELDS, _m365_job_title, _graph_writeback,
    _graph_set_manager, _SKU_NAMES, _DEFAULT_SKU_PART, list_skus, ProvisionIn, provision_employee,
    LinkM365In, m365_account, link_m365, provision_runs, NOT_A_PERSONS_ACCOUNT, push_to_entra,
    _AVATAR_BUCKET, _IMAGE_TYPES, _MAX_AVATAR_BYTES, upload_photo, _COMPANY_DOMAINS, _primary_addr,
    _in_company_domain, _one_domain, _norm_domains, _entity_domain_map, _assign_company_by_domain,
    _split_name, _RESOURCE_HINTS, _is_non_person, _non_person_why, _emp_is_non_person, _graph_directory,
    sync_m365, _pull_from_m365, SYNC_STOPPED, _sync_run_stopped, _serialize_sync_run, _two_way_sync_task,
    sync_m365_two_way, sync_m365_two_way_status, sync_photos, pull_entra_photo, resend_welcome)
from routers.hr_companies import (  # noqa: E402,F401
    EntityIn, EntityUpdate, _norm_emails, _check_signatory_email, _check_hr_contacts, _HR_POWER_FIELDS,
    _guard_hr_power_fields, _norm_manager_emails, _norm_region, _serialize_entity, list_entities,
    create_entity, update_entity, _count_phrase, _join_phrases, _entity_references, delete_entity,
    upload_entity_logo, entity_signature_templates, _MAX_SENDER_OVERRIDE_CUSTOM_FIELDS,
    _clean_custom_fields, SenderOverridesIn, _sender_overrides_wide, get_signature_sender_overrides,
    save_signature_sender_overrides, SenderOverridePreviewIn, preview_sender_override,
    upload_sender_override_logo, _GROUP_MANAGER_KEY, GroupManagerIn, get_group_manager, set_group_manager,
    _DEFAULT_DEPTS, _dept_key, _is_primary_greens, _ensure_departments, _serialize_dept, list_departments,
    DepartmentIn, add_department, DepartmentUpdate, _my_teams, department_team, update_department,
    delete_department, WorkSiteIn, WorkSiteUpdate, CompanySitesIn, _site_links, _serialize_site,
    _clean_office_ips, _LOCATION_SOURCES, _check_location_source, company_sites, allowed_site_ids,
    _set_allowed_sites, _link_site, _set_site_companies, _assert_site_editable, list_work_sites,
    create_work_site, update_work_site, MapLinkIn, resolve_work_site_link, _FENCE_CHECK_DAYS,
    work_site_fence_check, delete_work_site, add_company_work_sites, remove_company_work_site)
from routers.hr_holidays import (  # noqa: E402,F401
    _HOLIDAY_TYPES, _HOLIDAY_TYPE_WORDS, CompanyHolidayIn, CompanyHolidayPatchIn, _serialize_holiday,
    _country_codes, _holiday_audit, _require_company_in_scope, _create_or_merge_holiday,
    list_company_holidays, create_company_holiday, update_company_holiday, reset_company_holiday,
    delete_company_holiday, HolidayPolicyHolidayIn, HolidayPolicyIn, HolidayCopyYearIn, HolidaySkipIn,
    _policy_holidays_from_body, _assignments_by_policy, _serialize_policy, _require_policy_owner,
    _replace_assignments, _owner_company, list_holiday_policies, create_holiday_policy,
    update_holiday_policy, preview_holiday_policy, copy_holiday_policy_year, delete_holiday_policy,
    _persist_keys, _assign_policy, company_holiday_calendar, assign_holiday_policy,
    unassign_holiday_policy, skip_policy_holiday, apply_holiday_policy, public_holidays)
from routers.hr_pay import (  # noqa: E402,F401
    CompensationIn, get_compensation, _SALARY_PER_MONTH, sync_comp_from_rate, _OT_RULES,
    default_overtime_rule, _work_state_out, payroll_fields, _country_of, _person_country,
    sync_rate_from_comp, _rate_history_rows, ensure_rate_history, adopt_pending_role, move_pay_to_email,
    adopt_pending_pay, append_rate_history, rate_history_list, rate_history_out, RevealIn, reveal_number,
    PAY_ON_FILE, _LOCKED_WITH_PAY, save_compensation, WorkersCompIn, workers_comp_out, get_workers_comp,
    add_workers_comp)
from routers.hr_hiring import (  # noqa: E402,F401
    _STAGES, _STAGE_MOVES, INACTIVE_AFTER_DAYS, _STAGE_HINTS, OFFER_LOCKED, _DETAIL_WORDS,
    _LOCKED_DETAILS, _details_changed, _hr_notify, CandidateIn, CandidateUpdate, _is_inactive,
    SKIP_TO_STAGES, _may_skip, _may_edit_hiring, _ser_candidate, HIRING_SOURCES, _EMAIL_RE, _job_role_for,
    _opening_for, _check_candidate_email, hiring_setup_check, hiring_options, _work_locations,
    _interview_addresses, _hiring_ai_on, _offer_docs_of, _offer_has_jd, _cand_in_scope, list_candidates,
    candidate_decision, candidate_history, CandidateNoteIn, add_candidate_note, _STAGE_WORDS,
    _duplicate_candidate, hiring_bell_action, _check_date, create_candidate,
    create_employee_from_candidate, update_candidate, HiredAsIn, candidate_hired_as, delete_candidate,
    _RESUME_TYPES, upload_resume, candidate_resume_url)
from routers.hr_mailbox_export import (  # noqa: E402,F401
    _EXPORT_BUCKET, _EXPORT_MSG_CAP, _ser_export, _clean_part, _export_filename, _after_export,
    _run_mailbox_export, _export_mailbox, _audit_mailbox, _EXPORT_STALE_SEC, EXPORT_INTERRUPTED,
    _export_live, fail_stale_mailbox_exports, start_mailbox_export, latest_mailbox_export,
    mailbox_export_status, mailbox_export_url)
