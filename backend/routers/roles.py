import os
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session
from pydantic import BaseModel
from typing import Optional
from database import get_db
from models import NexusRole, NexusPersonPref
from auth import get_current_user, require_administrator, require_level, invalidate_role_cache

router = APIRouter(prefix="/roles", tags=["roles"])

VALID_ROLES = {"employee", "supervisor", "manager", "administrator", "owner"}

ROLE_LEVEL = {
    "employee":      1,
    "supervisor":    2,
    "manager":       3,
    "administrator": 4,
    "owner":         5,
}


# Profile > Date Format (Pranshu, Oct 20 2026): the order a person reads dates
# in, everywhere in Nexus (frontend lib/datetime.js). The first is the default.
DATE_FORMATS = ("MM/DD/YYYY", "DD/MM/YYYY", "YYYY-MM-DD", "DD MMM YYYY")


def _date_format(db: Session, email: str) -> str:
    row = db.query(NexusPersonPref).filter(NexusPersonPref.email == (email or "").lower()).first()
    return row.date_format if row is not None and row.date_format in DATE_FORMATS else DATE_FORMATS[0]


def _seed_if_empty(db: Session):
    """If the nexus_roles table is empty, seed the owner from env var."""
    owner_email = os.getenv("NEXUS_OWNER_EMAIL", "").lower().strip()
    if not owner_email:
        return
    if db.query(NexusRole).count() == 0:
        db.add(NexusRole(email=owner_email, role="owner", assigned_by="system"))
        db.commit()


def _get_role(email: str, db: Session) -> str:
    row = db.query(NexusRole).filter(NexusRole.email == email.lower()).first()
    return row.role if row else "employee"


def _job_title(db: Session, email: str) -> str:
    """The person's job title from People, '' when none."""
    from sqlalchemy import func
    from models import NexusEmployee
    row = (db.query(NexusEmployee.job_title)
           .filter(func.lower(NexusEmployee.work_email) == (email or "").lower()).first())
    return (row.job_title or "").strip() if row else ""


class RoleAssignment(BaseModel):
    role:         str
    assigned_by:  str   # email of the person making the change
    display_name: Optional[str] = ""  # from Microsoft Graph - lets us show names instead of emails elsewhere

class SyncRequest(BaseModel):
    emails: list[str]


@router.post("/sync")
def sync_users(body: SyncRequest, user: dict = Depends(require_level(4)), db: Session = Depends(get_db)):
    """Insert all provided emails with role='employee' if they don't already have a row."""
    new_count = 0
    for email in body.emails:
        email = email.lower().strip()
        if not email:
            continue
        exists = db.query(NexusRole).filter(NexusRole.email == email).first()
        if not exists:
            db.add(NexusRole(email=email, role="employee", assigned_by="system"))
            new_count += 1
    if new_count:
        db.commit()
    return {"synced": new_count, "total": len(body.emails)}


def _can_post_entries(db: Session, email: str) -> bool:
    import ama_review
    from auth import _MODULE_LEVEL_RANK, _module_level
    # The kept grants first: for nearly everyone that is the answer, with no read.
    return _module_level(email, ama_review.POST_GRANT, db) >= _MODULE_LEVEL_RANK["editor"] and ama_review.may_push(db, email)


@router.get("/me")
def get_my_role(
    user: dict = Depends(get_current_user),
    db:   Session = Depends(get_db),
):
    """Return the caller's role - identity is taken from the verified token, never from a param."""
    _seed_if_empty(db)
    role = _get_role(user["email"], db)
    # is_external: set by auth.apply_external_policy for allowlisted B2B guests.
    # The frontend uses it to narrow the sidebar/routes to granted modules only.
    # Externals are also hard-capped at employee level server-side, so report
    # that cap here rather than any stray nexus_roles row.
    if user.get("external"):
        return {"email": user["email"], "role": "employee", "is_external": True,
                "level": 1, "title": _job_title(db, user["email"]),
                "date_format": _date_format(db, user["email"]),
                "home_zone": _home_zone(db, user["email"])}
    # hr_scope: the caller's own company-scoped People access (Neil, Aug 25) -
    # a list of HrEntity ids, or null when unrestricted. The frontend hides
    # company-wide actions (M365 sync, Company setup) and shows a scope chip.
    # hr_team (Oct 6): the manager tier sees their own team in People - People
    # and Time only, five read-only profile tabs, no pay. hr_scope is then [].
    from auth import hr_scope, is_team_scope
    # time_tracking_exempt (Oct 8): salaried people have no time clock, so the
    # dashboard must know it the moment it knows the role - before any time
    # widget is placed or offered - rather than after /timeclock/status.
    from routers.timeclock import is_time_tracking_exempt
    scope = hr_scope(user, db)
    # A backup manager standing in for the manager (auth.stand_in, 12/09/2026)
    # holds People at that manager's level with no grant of their own - the
    # screens add it to what the person's Access Groups give.
    from auth import _MODULE_LEVEL_RANK, stand_in
    covers = stand_in(user["email"], db)
    borrowed = next((k for k, v in _MODULE_LEVEL_RANK.items() if v == covers["rank"] and k != "owner"), "") if covers["rank"] else ""
    # level / title (Neil, 11/02/2026): the tier as a number for the marks
    # (TierMark) and the person's job title for the line under their name -
    # the menus show the title, never the tier word.
    return {"email": user["email"], "role": role, "is_external": False,
            "level": ROLE_LEVEL.get(role, 1),
            "title": _job_title(db, user["email"]),
            "hr_scope": sorted(scope) if scope is not None else None,
            "hr_team": is_team_scope(scope) or bool(covers["rank"]),
            "stand_in_grants": {"hr": borrowed} if borrowed else {},
            "time_tracking_exempt": is_time_tracking_exempt(db, user["email"]),
            "date_format": _date_format(db, user["email"]),
            # home_zone (Neil, 11/13/2026: "If we are out of our main time
            # zone it should show the original time zone we are from as a
            # secondary time zone"): the IANA zone the person works in - their
            # Shift preset's zone, else their company's team zone, else the
            # tenant's, else California (item_due.zone_for, the one reading).
            # The Dashboard's clock shows it beside the device's own time
            # whenever the two read differently.
            "home_zone": _home_zone(db, user["email"]),
            # can_post_entries (Neil, 12/30/2026): whether the caller may write
            # journal entries to Intacct - what shows the New Journal Entry
            # shortcuts. The grant alone (never a tier), and not while acting
            # as somebody by a person who does not hold it. The entry editor's
            # own routes decide; this only saves drawing a button.
            "can_post_entries": _can_post_entries(db, user["email"]),
            # hr_contact_for (11/02/2026): the companies whose HR contact the
            # caller is (People > Companies) - HR for them whatever their
            # grant says (hr_access.is_hr_for_company), so a screen can show
            # an HR action the server would allow (Send Federal Form).
            "hr_contact_for": _hr_contact_for(db, user["email"]),
            # Settings walls (11/02/2026): whether the caller sees past the
            # company walls (a Super Administrator - auth.is_global_admin),
            # and the companies whose shift and pay settings they may change
            # (timeclock._manage_companies: null = company-wide, so the
            # "Every company" face of those settings opens for them).
            "is_global_admin": _is_global_admin(db, user),
            "manage_companies": _manage_companies_out(db, user),
            # A company wall confines the caller (auth.company_scope is not
            # None): the organization-wide records (branding, shared rules)
            # are not theirs (Settings' orgWide reads is_global_admin, 11/02/2026).
            "company_walled": _company_walled(db, user),
            # The same companies with their names, for Settings' company list
            # when People's /hr/entities is not the caller's to read (a
            # manager who may still change their company's shift settings).
            "manage_company_rows": _manage_company_rows(db, user)}


def _home_zone(db: Session, email: str) -> str:
    try:
        from item_due import zone_for
        return zone_for(db, email)
    except Exception:   # noqa: BLE001 - no zone worked out reads as the company's home clock
        return "America/Los_Angeles"


def _manage_company_rows(db: Session, user: dict) -> list:
    from models import HrEntity
    from routers.timeclock import _manage_companies
    allowed = _manage_companies(db, user)
    if not allowed:
        return []
    return [{"id": e.id, "name": e.name or ""} for e in
            db.query(HrEntity.id, HrEntity.name).filter(HrEntity.id.in_(sorted(allowed))).order_by(HrEntity.name).all()]


def _company_walled(db: Session, user: dict) -> bool:
    from auth import company_scope
    return company_scope(user, db) is not None


def _is_global_admin(db: Session, user: dict) -> bool:
    from auth import is_global_admin
    return bool(is_global_admin(user, db))


def _manage_companies_out(db: Session, user: dict):
    from routers.timeclock import _manage_companies
    allowed = _manage_companies(db, user)
    return None if allowed is None else sorted(allowed)


def _hr_contact_for(db: Session, email: str) -> list:
    from models import HrEntity
    me = (email or "").strip().lower()
    if not me:
        return []
    out = []
    for ent in db.query(HrEntity.id, HrEntity.hr_contact_email).all():
        raw = (ent.hr_contact_email or "")
        if me in [e.strip().lower() for e in raw.split(",") if e.strip()]:
            out.append(ent.id)
    return sorted(out)


class DateFormatIn(BaseModel):
    date_format: str


@router.put("/me/date-format")
def save_my_date_format(body: DateFormatIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The signed-in person's own date order - nobody sets it for anyone else."""
    if body.date_format not in DATE_FORMATS:
        raise HTTPException(status_code=422, detail=f"Date format must be one of: {', '.join(DATE_FORMATS)}")
    from datetime import datetime, timezone
    em = user["email"].lower()
    row = db.query(NexusPersonPref).filter(NexusPersonPref.email == em).first()
    if row is None:
        row = NexusPersonPref(email=em)
        db.add(row)
    row.date_format = body.date_format
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return {"date_format": row.date_format}


# Digest emails (the legal compliance pass, 11/02/2026, email_optout.py): the
# person's own switches, and what the one-click "Stop These Emails" link in
# each digest calls once the signed-in app opens. Only ever your own.
class EmailOptoutIn(BaseModel):
    kind: str
    on: bool


@router.get("/me/email-optouts")
def my_email_optouts(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import email_optout
    return email_optout.prefs(db, user["email"])


@router.put("/me/email-optouts")
def save_my_email_optout(body: EmailOptoutIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import email_optout
    if body.kind not in email_optout.KINDS:
        raise HTTPException(status_code=422, detail="Unknown email")
    try:
        return email_optout.set_on(db, user["email"], body.kind, body.on)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


# Workflow texts (11/05/2026, workflows/packs/core.py "sms"): whether a
# workflow's Send A Text Message may text this person (on by default), and
# whether there is a phone on their People record to text. Only ever your own.
class TextPrefIn(BaseModel):
    workflowTexts: bool


def _text_pref_out(db: Session, email: str) -> dict:
    from sqlalchemy import func
    from models import NexusEmployee
    row = db.get(NexusPersonPref, email)
    emp = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == email).first()
    on = row is None or row.workflow_sms is None or bool(int(row.workflow_sms))
    return {"workflowTexts": on, "phone": bool(emp is not None and (emp.phone or "").strip())}


@router.get("/me/text-prefs")
def my_text_prefs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _text_pref_out(db, (user.get("email") or "").strip().lower())


@router.put("/me/text-prefs")
def save_my_text_prefs(body: TextPrefIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    from datetime import datetime, timezone
    email = (user.get("email") or "").strip().lower()
    row = db.get(NexusPersonPref, email)
    if row is None:
        row = NexusPersonPref(email=email)
        db.add(row)
    row.workflow_sms = 1 if body.workflowTexts else 0
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return _text_pref_out(db, email)


# Birthday and work anniversary posts in Teams (12/30/2026,
# teams_celebrations.py): on by default. Only ever your own.
class CelebrationsIn(BaseModel):
    on: bool


@router.get("/me/celebrations")
def my_celebrations(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import teams_celebrations
    return {"on": teams_celebrations.wants(db, user["email"])}


@router.put("/me/celebrations")
def save_my_celebrations(body: CelebrationsIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import teams_celebrations
    teams_celebrations.set_wants(db, user["email"], body.on)
    return {"on": body.on}


@router.get("")
def get_all_roles(
    user: dict = Depends(require_administrator),
    db:   Session = Depends(get_db),
):
    """Return all role assignments. Requires administrator or above. A walled
    caller - an Administrator, always (Neil, 11/02/2026) - gets only the
    people inside their companies (and those with no company)."""
    import auth
    rows = db.query(NexusRole).all()
    scope = auth.company_scope(user, db)
    if scope is not None:
        emp_co = auth.company_of_email_map(db)
        rows = [r for r in rows
                if auth.company_ok(emp_co.get((r.email or "").lower(), ""), scope, shared_when_blank=True)]
    return [{"email": r.email, "role": r.role, "display_name": r.display_name or "",
             "assigned_by": r.assigned_by, "tier_pinned": bool(getattr(r, "tier_pinned", False))} for r in rows]


@router.get("/directory")
def get_directory(
    user: dict = Depends(get_current_user),
    db:   Session = Depends(get_db),
):
    """People picker for on-behalf flows - names and emails only, no roles.
    Open to every authenticated user.

    Curated (Sep 22, 2026): only people on the Nexus People list - current staff
    with a work mailbox, never guest/external identities. nexus_roles holds a
    row for EVERY account that ever received access, external contacts and
    their personal Gmail addresses included, and this endpoint used to hand
    that whole table to any signed-in user (Neil's security-debt list). The
    same rule /myhr/directory applies: offboarded and external stay out.

    Company wall (Aug 2026): once armed, narrowed to people in the caller's own
    companies, like /myhr/directory - so no cross-company picker leaks here either."""
    import auth
    from models import NexusEmployee
    rows = db.query(NexusRole).order_by(NexusRole.email).all()
    scope = auth.company_scope(user, db)
    people = db.query(NexusEmployee.work_email, NexusEmployee.company,
                      NexusEmployee.status, NexusEmployee.identity_type).all()
    allowed = {(e.work_email or "").lower()
               for e in people
               if (e.work_email or "").strip()
               and (e.status or "") != "offboarded"
               and (e.identity_type or "") not in ("guest", "external")
               and (scope is None or (e.company or "") in scope)}
    if scope is not None and not scope:
        allowed = set()          # walls armed, caller in no company: fail closed
    rows = [r for r in rows if (r.email or "").lower() in allowed]
    return [
        {
            "email": r.email,
            "name": r.display_name or " ".join(p.capitalize() for p in r.email.split("@")[0].replace("_", ".").split(".") if p),
        }
        for r in rows
    ]


@router.put("/{email}")
def assign_role(
    email: str,
    body:  RoleAssignment,
    user:  dict = Depends(get_current_user),
    db:    Session = Depends(get_db),
):
    """Assign a role. Requester identity comes from the verified token - not the request body."""
    target_email = email.lower().strip()
    new_role     = body.role.lower().strip()

    if new_role not in VALID_ROLES:
        raise HTTPException(status_code=400, detail=f"Invalid role '{new_role}'")

    requester_level = user["level"]
    target_level    = ROLE_LEVEL.get(new_role, 1)

    if requester_level < ROLE_LEVEL["administrator"]:
        raise HTTPException(status_code=403, detail="Need Administrator or Super Administrator role to manage roles")
    # Someone outside the caller's companies: 404, as if not there.
    import auth
    auth.assert_person_in_scope(target_email, user, db)

    # IT Admins can delegate access, but only "down" - strictly below their own
    # level - and may not create, edit, or demote peer/other admins. Creating
    # or changing anyone at IT Admin level or above is reserved for Global Admin
    # (the one role that can do anything, including destructive system changes).
    if user["role"] != "owner":
        if target_level >= requester_level:
            raise HTTPException(status_code=403, detail="You can only grant access up to one level below your own role")
        existing_role = _get_role(target_email, db)
        if ROLE_LEVEL.get(existing_role, 1) >= ROLE_LEVEL["administrator"]:
            raise HTTPException(status_code=403, detail="Only a Super Administrator can change another admin's access")

    display_name = (body.display_name or "").strip()

    row = db.query(NexusRole).filter(NexusRole.email == target_email).first()
    if row:
        row.role        = new_role
        row.assigned_by = user["email"]
        # Setting a person's tier directly PINS it: this is a deliberate per-person
        # override, so editing their job role's seniority tier will no longer
        # re-stamp them. Cleared if they are later (re)assigned to a job role.
        row.tier_pinned = True
        if display_name:
            row.display_name = display_name
    else:
        row = NexusRole(email=target_email, role=new_role, display_name=display_name,
                        assigned_by=user["email"], tier_pinned=True)
        db.add(row)
    db.commit()
    invalidate_role_cache(target_email)
    return {"email": target_email, "role": new_role}
