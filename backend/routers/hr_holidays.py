"""A company's holidays and the shared holiday policies.

Split out of routers/hr.py on 12/30/2026, moved as it was. It adds its routes to
that file's router, and hr.py loads it and keeps every name: import from
`routers.hr`, never from here. A name read as `hr.x` lives there, or is one a
test replaces there.
"""
import holiday_policies
import holiday_sources
import json
import re
import uuid
from database import get_db
from datetime import datetime, timezone
from fastapi import Depends, HTTPException
from models import HrCompanyHoliday, HrEntity, HrHolidayPolicy, NexusEmployee
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from typing import Optional
from routers import hr
from routers.hr import router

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
    scope = hr.hr_scope(user, db)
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
def list_company_holidays(entity_id: str, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    _require_company_in_scope(user, db, entity_id)
    rows = (db.query(HrCompanyHoliday).filter(HrCompanyHoliday.company_id == entity_id)
            .order_by(HrCompanyHoliday.date).all())
    return [_serialize_holiday(h) for h in rows]


@router.post("/entities/{entity_id}/holidays")
def create_company_holiday(entity_id: str, body: CompanyHolidayIn,
                           user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
                           user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
                          user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
                           user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
            scope = hr.hr_scope(user, db)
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
    scope = hr.hr_scope(user, db)
    if scope is not None and (policy.company_id or "") not in scope:
        raise HTTPException(403, "Only the company that created this policy can edit or delete it")


def _replace_assignments(db: Session, user: dict, policy_id: str, requested: list) -> dict:
    """The policy applies to `requested` from now on. A scoped admin may only
    name companies in their scope; assignments to companies they cannot see
    are kept as they are. {added: [ids], removed: [ids]}."""
    from models import HrHolidayPolicyAssignment
    scope = hr.hr_scope(user, db)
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
    scope = hr.hr_scope(user, db)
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
def list_holiday_policies(user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    rows = db.query(HrHolidayPolicy).order_by(HrHolidayPolicy.name).all()
    by_policy = _assignments_by_policy(db)
    names = {e.id: e.name for e in db.query(HrEntity.id, HrEntity.name).all()}
    scope = hr.hr_scope(user, db)
    return [_serialize_policy(p, db, user, by_policy.get(p.id, []), names, scope) for p in rows]


@router.post("/holiday-policies")
def create_holiday_policy(body: HolidayPolicyIn, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
                          user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
                           user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
    scope = hr.hr_scope(user, db)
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
                             user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
def delete_holiday_policy(policy_id: str, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
                             user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """The company face of Settings > Companies > Holiday Calendar: the
    policies assigned to it, its effective holidays for the year (policy and
    own), the policy holidays it skipped and the policies it could add."""
    _require_company_in_scope(user, db, entity_id)
    return holiday_policies.company_calendar(db, entity_id, year)


@router.post("/entities/{entity_id}/holiday-policies/{policy_id}")
def assign_holiday_policy(entity_id: str, policy_id: str, year: Optional[int] = None, confirm: bool = False,
                          replace: Optional[str] = None,
                          user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
                            user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
                        user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
                         user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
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
def public_holidays(country: str = "US", year: Optional[int] = None, user: dict = Depends(hr.require_hr_read)):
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
