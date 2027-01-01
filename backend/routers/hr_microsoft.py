"""Microsoft 365 for a person: the account (Provision), the photo, both directory syncs, the welcome email.

Split out of routers/hr.py on 12/30/2026, moved as it was. It adds its routes to
that file's router, and hr.py loads it and keeps every name: import from
`routers.hr`, never from here. A name read as `hr.x` lives there, or is one a
test replaces there.
"""
import department_teams
import httpx
import json
import os
import people_guard
import re
import secrets
import time
import uuid
from database import get_db
from datetime import datetime, timezone
from fastapi import BackgroundTasks, Depends, File, HTTPException, UploadFile
from models import HrEntity, HrProvisionRun, HrProvisionStep, HrRemovedIdentity, NexusEmployee
from phone_format import standard as standard_phone
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session
from typing import List, Optional
from routers import hr
from routers.hr import router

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
    if not all([hr._AZ_TENANT, hr._AZ_CLIENT, hr._AZ_SECRET]):
        raise HTTPException(503, "Provisioning not configured - set AZURE_TENANT_ID/CLIENT_ID/CLIENT_SECRET")
    resp = httpx.post(
        f"https://login.microsoftonline.com/{hr._AZ_TENANT}/oauth2/v2.0/token",
        data={"grant_type": "client_credentials", "client_id": hr._AZ_CLIENT,
              "client_secret": hr._AZ_SECRET, "scope": "https://graph.microsoft.com/.default"},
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
def list_skus(user: dict = Depends(hr.require_hr_write)):
    token = hr._graph_token()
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




PROVISION_OFF = ("Provision works only on the live site - from here it would create a real account in the "
                 "company's Microsoft 365. Nothing was created.")


class ProvisionIn(BaseModel):
    work_email:      str
    license_sku_id:  Optional[str] = ""          # legacy single-select
    license_sku_ids: Optional[List[str]] = None  # multi-select (admin-center style)
    usage_location:  Optional[str] = ""          # ISO 3166 alpha-2 - blank = where they work (nobody is asked)


@router.post("/employees/{eid}/provision")
def provision_employee(eid: str, body: ProvisionIn, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    # Never through Act As (Neil, 12/29/2026): pay, a person's own record and
    # a Microsoft account are not opened while acting as someone.
    people_guard.refuse_acting(user, "Provision")
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(emp, hr.hr_scope(user, db))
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
        taken = m365_link.lookup(hr._graph_token(), upn)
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
    # The record held another address: the tier, the groups and the limits move
    # to the new one below, as on a profile save, so its rule is asked here too.
    if (emp.work_email or "").strip() and emp.work_email.strip().lower() != upn:
        people_guard.refuse_email_change(db, user, emp)
    # Dev shares production's Microsoft tenant: a test person became a real
    # account with a paid license (People review, 01/01/2027).
    if not hr._entra_writes_enabled():
        raise HTTPException(409, PROVISION_OFF)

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
        token = hr._graph_token()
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
                    hr.move_pay_to_email(db, was_email, upn)
                    moved_access = hr.move_access_to_email(db, was_email, upn, emp.id)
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
                hr.adopt_pending_pay(db, emp, user["email"])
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
        "employee": hr._pay_view(hr._serialize(emp, db=db), user, db),
    }


class LinkM365In(BaseModel):
    work_email: Optional[str] = ""   # only for a record that has no work email yet


@router.get("/employees/{eid}/m365-account")
def m365_account(eid: str, work_email: str = "", user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """What Microsoft 365 holds for this person (Neil, 12/28/2026) - so their
    page offers Provision only when there is no account to make it fail, and
    Link when the account is already there. Reading only."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(emp, hr.hr_scope(user, db))
    import m365_link
    try:
        out = m365_link.public(m365_link.account(db, emp, work_email=work_email), emp)
        return {**out, "canProvision": hr._entra_writes_enabled()}   # Provision's own rule (PROVISION_OFF)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(424, f"Microsoft 365 did not answer. ({str(e)[:120]})")


@router.post("/employees/{eid}/link-m365")
def link_m365(eid: str, body: LinkM365In = None, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Join this record to the Microsoft 365 account at its work address. A
    person's own press, never automatic: the link starts the two-way contact
    sync, and the first pass runs here so the answer says what moved."""
    people_guard.refuse_acting(user, "Linking a Microsoft account")   # never through Act As (Neil, 12/29/2026)
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(emp, hr.hr_scope(user, db))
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
    out = hr._pay_view(hr._serialize(emp, db=db), user, db)
    out["m365Result"] = {**result, "writesEnabled": hr._entra_writes_enabled()}
    return out


@router.get("/employees/{eid}/provision/runs")
def provision_runs(eid: str, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    hr._assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == eid).first(), hr.hr_scope(user, db))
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
def push_to_entra(eid: str, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Push this person's name / title / department / phone / office (and manager,
    best-effort) from Nexus back to their linked Entra account. The mirror of
    Sync-from-M365, for when Nexus is the source of a profile change."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(emp, hr.hr_scope(user, db))
    if not emp.m365_id:
        raise HTTPException(400, "This person has no linked M365 account to push to.")
    if not hr._entra_writes_enabled():
        raise HTTPException(403, _ENTRA_WRITES_OFF_MSG)
    # A Graph/token failure must surface as a clean error, not an unhandled 500 -
    # a raw 500 bypasses CORSMiddleware and the browser only sees "Failed to fetch".
    try:
        token = hr._graph_token()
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
        written = hr._graph_writeback(token, emp, db, left_out)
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
        manager = hr._graph_set_manager(token, emp)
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
                 user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(emp, hr.hr_scope(user, db))
    ext = _IMAGE_TYPES.get(file.content_type or "")
    if not ext:
        raise HTTPException(400, "Photo must be JPEG, PNG, WebP or GIF")
    data = file.file.read()
    if len(data) > _MAX_AVATAR_BYTES:
        raise HTTPException(400, "Photo must be under 5 MB")
    path = f"{eid}/{uuid.uuid4()}.{ext}"
    resp = httpx.post(
        f"{hr._SUPABASE_URL}/storage/v1/object/{_AVATAR_BUCKET}/{path}",
        headers={**hr._storage_headers(), "Content-Type": file.content_type,
                 "cache-control": "max-age=31536000"},
        content=data, timeout=60,
    )
    if not resp.is_success:
        raise HTTPException(424, f"Storage upload failed: {resp.text[:200]}")
    old = emp.photo_url or ""
    emp.photo_url = f"{hr._SUPABASE_URL}/storage/v1/object/public/{_AVATAR_BUCKET}/{path}"
    emp.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    import avatar_files   # the replaced photo leaves storage (11/02/2026)
    avatar_files.forget(db, old, emp.id)
    db.refresh(emp)
    return hr._pay_view(hr._serialize(emp, db=db), user, db)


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
        "mail,jobTitle,department,mobilePhone,officeLocation,country,accountEnabled&$top=999"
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
def sync_m365(user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Pull the M365 directory into HR (see _pull_from_m365)."""
    hr._require_unrestricted(user, db)   # whole-tenant by nature
    return hr._pull_from_m365(db, user["email"])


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
    token = hr._graph_token()
    domain_map = hr._entity_domain_map(db)    # Company-setup domain tags
    extra_domains = tuple(domain_map)
    company = [g for g in hr._graph_directory(token) if _in_company_domain(_primary_addr(g), extra_domains)]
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
    # A number with no code is read in the person's country, else Microsoft's
    # for them, else their company's (People review, 01/01/2027: the country was
    # never asked for, so an Indian mobile was stored as a US one).
    from countries import country_code
    from holiday_policies import company_countries
    lives = company_countries(db, {e.company for e in existing if e.company} | set(domain_map.values()))

    def phone_country(g: dict, own: str, company_id: str) -> str:
        there = (g.get("country") or "").strip()
        return own or country_code(there) or there or lives.get(company_id or "", "")
    # Identities intentionally removed from Nexus - the sync must NOT resurrect them
    # from Entra even though their Microsoft account still exists.
    _tomb = db.query(HrRemovedIdentity).all()
    tomb_ids    = {t.m365_id.lower() for t in _tomb if t.m365_id}
    tomb_emails = {t.work_email.lower() for t in _tomb if t.work_email}

    now = datetime.now(timezone.utc).isoformat()
    # Compute the next code once and increment locally - _next_code re-reads the
    # DB and uncommitted rows aren't flushed, so calling it per-create repeats.
    next_num = int(hr._next_code(db).split("-")[1])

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
                hr.adopt_pending_pay(db, emp, actor_email)
            for local, remote in (("phone", "mobilePhone"), ("job_title", "jobTitle"),
                                  ("location", "officeLocation"), ("department", "department")):
                if not getattr(emp, local) and (g.get(remote) or "").strip():
                    setattr(emp, local, standard_phone(g[remote], phone_country(g, emp.country, emp.company))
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
                phone=standard_phone(g.get("mobilePhone") or "",
                                     phone_country(g, "", domain_map.get(addr.split("@")[-1], ""))),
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
            pull = hr._pull_from_m365(db, actor_email)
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
        if not hr._entra_writes_enabled():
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
        token = hr._graph_token()
        errors = []
        for i, emp in enumerate(emps):
            try:
                hr._graph_writeback(token, emp, db)
                # False = they have a manager and Microsoft 365 did not take it
                # (not found there, or the write was refused): not a clean push.
                if hr._graph_set_manager(token, emp) is False:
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
                      user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Start a full two-way sync: pull the directory (add / backfill and list,
    exactly the single-direction sync), then push EVERY linked profile back to Entra -
    titles level-stripped, Nexus values winning wherever Nexus has one. Returns
    immediately; poll .../status for progress. One run at a time."""
    from models import M365SyncRun
    hr._require_unrestricted(user, db)   # whole-tenant by nature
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
def sync_m365_two_way_status(user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    from models import M365SyncRun
    hr._require_unrestricted(user, db)   # the run summary spans every company
    run = db.query(M365SyncRun).order_by(M365SyncRun.started_at.desc()).first()
    return _serialize_sync_run(run) if run else {"phase": "none"}


@router.post("/employees/sync-photos")
def sync_photos(user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Bring in every linked person's new or changed Entra profile photo and
    point their profile at it. Only touches M365-linked rows (need a Graph id)
    of people who have not left; accounts with no photo in Entra are left
    as-is. Graph returns the largest available render at
    /users/{id}/photo/$value (404 = no photo set)."""
    hr._require_unrestricted(user, db)   # whole-tenant by nature
    token = hr._graph_token()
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
            f"{hr._SUPABASE_URL}/storage/v1/object/{_AVATAR_BUCKET}/{path}",
            headers={**hr._storage_headers(), "Content-Type": ctype, "cache-control": "max-age=31536000"},
            content=data, timeout=60,
        )
    except Exception:   # noqa: BLE001 - storage unreachable / not configured
        return "failed"
    if not up.is_success:
        return "failed"
    emp.photo_url = f"{hr._SUPABASE_URL}/storage/v1/object/public/{_AVATAR_BUCKET}/{path}"
    emp.updated_at = datetime.now(timezone.utc).isoformat()
    return "updated"


# ── Welcome email - branded, warm, role-aware (not the old two-liner) ────────

@router.post("/employees/{eid}/welcome-email")
def resend_welcome(eid: str, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Send Account Email: the username and how to sign in (hr_setup_email.account_ready)."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(emp, hr.hr_scope(user, db))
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
