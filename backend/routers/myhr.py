"""My HR - employee self-service (baseline: every signed-in employee).

Shows ONLY the caller's own record. The HR module stays the admin console for
the HR team; this router is the scoped-to-self counterpart:
  - my profile (safe fields - never compensation/bank/notes/status_log)
  - self-service edits to contact + emergency-contact fields
  - my signed documents (sealed e-sign PDFs where I was a party)
Leave (time off) reuses the existing /timeclock/timeoff endpoints.
"""
import html as html_lib
import json
import re
import uuid
from datetime import datetime, timezone, timedelta
from typing import Optional
from urllib.parse import quote

import httpx
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, UploadFile, File
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

import person_phones
import person_secrets
from phone_format import standard
import person_zone
from database import get_db
from people_guard import refuse_acting
from auth import get_current_user
from models import (NexusEmployee, HrEntity, HrSignRequest, HrSignParty, HrDocument,
                    ItemAssignment, ItemCheckout)
from routers.hr import (_SUPABASE_URL, _storage_headers, _DOC_BUCKET,
                        _AVATAR_BUCKET, _IMAGE_TYPES, _MAX_AVATAR_BYTES)
from routers.esign import _log, _note_final_view
from services.countries import COUNTRY_DIAL, NANP_COUNTRIES

router = APIRouter(prefix="/myhr", tags=["My HR"], dependencies=[Depends(get_current_user)])


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _me(db: Session, email: str) -> NexusEmployee:
    row = (db.query(NexusEmployee)
           .filter(func.lower(NexusEmployee.work_email) == email.lower()).first())
    if not row:
        raise HTTPException(404, "No HR record is linked to your account yet - ask HR to add you.")
    return row


def _profile_dict(e: NexusEmployee, db: Session, acting: bool = False) -> dict:
    """Own-record view: everything about *me* except restricted HR-side data.
    `acting` (someone is acting as them): the private block is left out - see
    the end."""
    manager = None
    if e.manager_email:
        m = (db.query(NexusEmployee)
             .filter(func.lower(NexusEmployee.work_email) == e.manager_email.lower()).first())
        if m:
            manager = f"{m.first_name} {m.last_name}".strip()
    # The National ID stays HR-side: My HR never showed it, sealed or not, and
    # is not sent its last four either (Neil, 12/29/2026, person_secrets.py).
    personal = person_secrets.personal_out(e.personal)
    personal.pop("nationalIdLast4", None)
    out = {
        "employeeCode": e.employee_code, "firstName": e.first_name, "lastName": e.last_name,
        "workEmail": e.work_email, "personalEmail": e.personal_email, "phone": e.phone,
        "otherPhones": person_phones.of(e),
        "jobTitle": e.job_title, "department": e.department, "employmentType": e.employment_type,
        "startDate": e.start_date, "manager": manager or "", "photoUrl": e.photo_url,
        "location": e.location, "status": e.status, "personal": personal,
        "workCountry": _phone_country(db, e),      # what a phone box starts at (Neil, 12/29/2026)
        # My Profile > Date & Time (11/13/2026): the zone and working hours the
        # person set ('' = not set) and, beside them, what the Contact
        # Directory works out for them until they do.
        "timeZone": person_zone.of(e), "workStart": e.work_start or "", "workEnd": e.work_end or "",
        "detectedTimeZone": _detected_zone(db, e),
        # My Documents > Employee Handbook (Neil, 12/02/2026): California
        # employees only (employee_handbook.py). handbookFolder = its files
        # are listed by GET /myhr/handbook; handbookUrl = a share link that
        # opens in a new tab. Neither for everyone else.
        **_handbook(db, e),
    }
    if acting:
        # A person's own record is not opened through Act As (Neil,
        # 12/29/2026): the screens still get the name, title, zone and hours
        # they draw with, and every key, but not the date of birth, the
        # addresses, the emergency contact, the personal email or an HR Only
        # number.
        out.update(personalEmail="", personal={}, otherPhones=person_phones.shared(person_phones.of(e)))
    return out


def _handbook(db: Session, e: NexusEmployee) -> dict:
    try:
        import employee_handbook as eh
        return {"handbookUrl": eh.link_for(db, e), "handbookFolder": bool(eh.folder_for(db, e))}
    except Exception:   # noqa: BLE001 - one section of My Documents, never a failed profile
        import logging
        logging.getLogger(__name__).exception("employee handbook check failed")
        return {"handbookUrl": "", "handbookFolder": False}


def _detected_zone(db: Session, e: NexusEmployee) -> str:
    try:
        from routers.directory import inferred_zone
        return inferred_zone(db, e)
    except Exception:   # noqa: BLE001 - a label on the profile, never a failed load
        return ""


@router.get("/paperwork")
def my_paperwork(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's own hiring paperwork while it is not done (Neil,
    12/18/2026: "it should go to the employee: you cannot get paid until it
    is actually done"). {"pending": False} when it is signed, when they were
    hired before Nexus sent packets, or when nothing was ever sent to them -
    that last one is HR's to fix, never the person's to be warned about."""
    import hr_paperwork
    emp = (db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == user["email"].lower()).first())
    st = hr_paperwork.state(db, emp)
    if not st or st["status"] == "missing":
        return {"pending": False}
    link = ""
    if st["status"] == "sent" and st["eventId"]:
        import hr_packet_docs as hpd
        from models import HrLifeEvent
        ev = db.query(HrLifeEvent).filter(HrLifeEvent.id == st["eventId"]).first()
        link = hpd.subject_sign_link(db, ev) if ev is not None else ""
    if user.get("acting_as"):
        # Their link signs their federal forms as them: never handed to
        # someone acting as them (Neil, 12/29/2026). The notice still shows.
        link = ""
    return {"pending": True, "status": st["status"], "onMe": st["onThem"], "link": link}


@router.get("/profile")
def my_profile(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _profile_dict(_me(db, user["email"]), db, acting=bool(user.get("acting_as")))


class ProfileIn(BaseModel):
    personal_email: Optional[str] = None
    phone: Optional[str] = None
    other_phones: Optional[list[dict]] = None   # person_phones.py
    emergency_name: Optional[str] = None
    emergency_relationship: Optional[str] = None
    emergency_phone: Optional[str] = None
    # My Profile > Date & Time (11/13/2026, person_zone.py): the person's own
    # IANA zone ('' = not set, keep inferring) and working hours, "HH:MM".
    time_zone: Optional[str] = None
    work_start: Optional[str] = None
    work_end: Optional[str] = None


def _phone_country(db: Session, e) -> str:
    """The country a number typed with no code belongs to: their own, else
    their company's (Neil, 12/29/2026, phone_format.py)."""
    from holiday_policies import company_countries, person_country
    if (e.country or "").strip() or not (e.company or ""):
        return (e.country or "").strip().upper()
    return person_country(e, company_countries(db, [e.company]).get(e.company, ""))


def _phones_text(e) -> str:
    """Their other numbers as one line, for the audit row."""
    return ", ".join(f"{p['kind']} {p['number']}{' (HR Only)' if p.get('hrOnly') else ''}" for p in person_phones.of(e))


@router.put("/profile")
def save_profile(body: ProfileIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Self-service subset only: contact details + emergency contact, and the
    person's own time zone and working hours. Anything else (name, job,
    department, bank, …) goes through HR."""
    refuse_acting(user, "Changing their profile")   # Neil, 12/29/2026: their own record, as Passwords
    e = _me(db, user["email"])
    em_before = dict((e.personal or {}).get("emergency") or {})
    before = {"personal_email": e.personal_email or "", "phone": e.phone or "",
              "other_phones": _phones_text(e),
              "emergency_name": em_before.get("name") or "",
              "emergency_relationship": em_before.get("relationship") or "",
              "emergency_phone": em_before.get("phone") or "",
              "time_zone": e.time_zone or "", "work_start": e.work_start or "", "work_end": e.work_end or ""}
    # Checked before anything is changed: a bad zone or half a pair of hours
    # refuses the whole save.
    try:
        zone = person_zone.clean_zone(body.time_zone) if body.time_zone is not None else None
        hours = None
        if body.work_start is not None or body.work_end is not None:
            hours = person_zone.clean_hours(
                body.work_start if body.work_start is not None else e.work_start,
                body.work_end if body.work_end is not None else e.work_end)
        lives_in = _phone_country(db, e)
        others = person_phones.clean(body.other_phones, lives_in) if body.other_phones is not None else None
    except ValueError as err:
        raise HTTPException(400, str(err))
    if others is not None:
        e.other_phones = others
    if zone is not None:
        e.time_zone = zone
    if hours is not None:
        e.work_start, e.work_end = hours
    if body.personal_email is not None:
        e.personal_email = body.personal_email.strip()[:200]
    if body.phone is not None:
        e.phone = standard(body.phone.strip()[:50], lives_in)
    if any(v is not None for v in (body.emergency_name, body.emergency_relationship, body.emergency_phone)):
        personal = dict(e.personal or {})
        emergency = dict(personal.get("emergency") or {})
        if body.emergency_name is not None:
            emergency["name"] = body.emergency_name.strip()[:120]
        if body.emergency_relationship is not None:
            emergency["relationship"] = body.emergency_relationship.strip()[:60]
        if body.emergency_phone is not None:
            emergency["phone"] = standard(body.emergency_phone.strip()[:50], lives_in)
        personal["emergency"] = emergency
        e.personal = personal
    e.updated_at = _now()
    # Field-level audit, the same row an HR edit writes (hr.apply_profile_update,
    # Sep 22): old -> new per field, so a changed phone or emergency contact can
    # be traced to the employee who changed it (11/11/2026 - this save wrote none).
    em_after = dict((e.personal or {}).get("emergency") or {})
    after = {"personal_email": e.personal_email or "", "phone": e.phone or "",
             "other_phones": _phones_text(e),
             "emergency_name": em_after.get("name") or "",
             "emergency_relationship": em_after.get("relationship") or "",
             "emergency_phone": em_after.get("phone") or "",
             "time_zone": e.time_zone or "", "work_start": e.work_start or "", "work_end": e.work_end or ""}
    changes = {k: [before[k][:120], after[k][:120]] for k in after if before[k] != after[k]}
    if changes:
        from models import AuditLog
        db.add(AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                        user_role=str(user.get("role") or ""), action="Changed employee fields",
                        resource_type="employee", resource_id=e.id,
                        details=json.dumps({"employee": e.work_email, "changes": changes,
                                            "source": "My HR (self-service)"})[:4000]))
    db.commit()
    return _profile_dict(e, db)


# ── My profile photo - every employee can add/change/remove their own,
#    without the "hr" Access Group grant hr.py's admin upload_photo needs
#    (Neil: "My Profile" in the header dropdown was a dead button - no
#    self-service path to a photo existed at all). ─────────────────────────

@router.post("/profile/photo")
def upload_my_photo(file: UploadFile = File(...),
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # Plain `def` on purpose (as are the other uploads in this file): the
    # storage POST and the queries are blocking, and FastAPI runs a `def`
    # endpoint in its threadpool. As `async def` they froze the whole worker
    # for the length of the upload (CLAUDE.md, the Aug 2 freeze class).
    e = _me(db, user["email"])
    ext = _IMAGE_TYPES.get(file.content_type or "")
    if not ext:
        raise HTTPException(400, "Photo must be JPEG, PNG, WebP or GIF")
    data = file.file.read()
    if len(data) > _MAX_AVATAR_BYTES:
        raise HTTPException(400, "Photo must be under 5 MB")
    path = f"{e.id}/{uuid.uuid4()}.{ext}"
    resp = httpx.post(
        f"{_SUPABASE_URL}/storage/v1/object/{_AVATAR_BUCKET}/{path}",
        headers={**_storage_headers(), "Content-Type": file.content_type,
                 "cache-control": "max-age=31536000"},
        content=data, timeout=60,
    )
    if not resp.is_success:
        raise HTTPException(502, f"Storage upload failed: {resp.text[:200]}")
    old = e.photo_url or ""
    e.photo_url = f"{_SUPABASE_URL}/storage/v1/object/public/{_AVATAR_BUCKET}/{path}"
    e.updated_at = _now()
    db.commit()
    import avatar_files   # the replaced photo leaves storage (11/02/2026)
    avatar_files.forget(db, old, e.id)
    return _profile_dict(e, db, acting=bool(user.get("acting_as")))


@router.delete("/profile/photo")
def remove_my_photo(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    e = _me(db, user["email"])
    old = e.photo_url or ""
    e.photo_url = ""
    e.updated_at = _now()
    db.commit()
    # "Profile photo removed" means removed: the picture leaves the public
    # avatars bucket too (11/02/2026, avatar_files.py).
    import avatar_files
    avatar_files.forget(db, old, e.id)
    return _profile_dict(e, db, acting=bool(user.get("acting_as")))


# ── Email signature (Sep 16, Neil): text-based (not an image, so it isn't
# blocked by clients that don't trust images from a new sender) signature
# built from the company's branding + this person's directory record. Name,
# role and company e-mail always come straight from the directory - the only
# self-service fields are a preferred display name, phone override and a
# choice of visual template, so the signature can't be used to impersonate a
# different role/title/e-mail ("keeps everybody honest" - Neil). Delivery
# into Outlook itself is a separate, not-yet-decided piece (Exchange
# transport rule vs. Outlook add-in) - for now this gives the employee HTML
# they can copy in.

_BRAND_GREEN = "#1f8a4d"

# Preset sign-off lines for the script-style templates (Sincerely/Kind Regards) -
# a short pick-list, not free text, so it stays professional and consistent
# (Pranshu, Sep 16). '' = no closing line / template's own default.
SIGNATURE_CLOSINGS = ["", "Sincerely", "Best regards", "Kind regards", "Warm regards"]


def _format_signature_phone(raw: str, country_code: str) -> str:
    """Prefix the employee's signature phone with their COMPANY's country's
    dial code (Pranshu, Sep 19: "NEXUS should be smart enough to fetch what
    is the country selected for the employee... show the number" in the
    right format) - +91 7595898853 for India, +1 (949) 201-9160 for the US.
    US/Canada (NANP) get the familiar "(area) exchange-line" grouping;
    everywhere else just gets "<dial code> <digits>", since no other
    country's local grouping convention is assumed. A raw value already
    starting with "+" (an employee who typed their own international
    prefix) is trusted as-is and left untouched."""
    raw = (raw or "").strip()
    if not raw or raw.startswith("+"):
        return raw
    # An extension is kept apart, never folded into the number (Nov 2026:
    # "949-201-9160 x12" printed as +1 (920) 191-6012).
    m = re.match(r"^(.*?)\s*(?:x|ext\.?|extension|#)\s*(\d+)\s*$", raw, re.IGNORECASE)
    main, ext = (m.group(1), m.group(2)) if m else (raw, "")
    tail = f" ext. {ext}" if ext else ""
    digits = re.sub(r"\D", "", main)
    if not digits:
        return raw
    if digits.startswith("00"):            # typed with the international 00 prefix
        return f"+{digits[2:]}{tail}"
    dial = COUNTRY_DIAL.get((country_code or "").upper(), "")
    if not dial:
        return raw
    if (country_code or "").upper() in NANP_COUNTRIES:
        if len(digits) == 11 and digits[0] == "1":
            digits = digits[1:]
        if len(digits) != 10:
            return raw                     # not a NANP number - print what was typed
        return f"{dial} ({digits[0:3]}) {digits[3:6]}-{digits[6:10]}{tail}"
    # Drop the domestic trunk 0 (India "07595898853" -> +91 7595898853).
    return f"{dial} {digits.lstrip('0') or digits}{tail}"


def _signature_fields(e: NexusEmployee, db: Session) -> dict:
    company = db.query(HrEntity).filter(HrEntity.id == e.company).first() if e.company else None
    full_name = (e.display_name or f"{e.first_name} {e.last_name}").strip()
    preferred = (e.signature_display_name or "").strip()
    # Preferred name is shown ALONGSIDE the real name, never in place of it -
    # "Pranshu Pandey "PP"", not just "PP" - so the signature still reads as
    # who someone actually is (Pranshu, Sep 16: was fully replacing the name;
    # Sep 19: switched from parens to quotes around the preferred name).
    name = f'{full_name} "{preferred}"' if preferred and preferred.lower() != full_name.lower() else full_name
    role = (e.designation or e.job_title or "").strip()
    # THIS employee's own country, not their company's (Sep 19: "phone number
    # in sign should be pulled from HR directory not from company setup" - a
    # company's registered country doesn't always match where a given
    # employee actually is, e.g. a US-registered company with staff in
    # India). Falls back to the company's country for anyone who hasn't set
    # their own yet, so existing signatures don't regress to no dial code.
    phone_country = (e.country or "").strip() or (company.country if company else "") or ""
    phone = _format_signature_phone((e.signature_phone or e.phone or "").strip(), phone_country)
    return {
        "name": name, "role": role, "phone": phone, "email": e.work_email or "",
        "photoUrl": e.photo_url or "",
        # Sign-off is personal now (Sep 19, Pranshu: "Admin should not have
        # the control of Sign off... it should be employee specific") - was
        # a company-wide admin choice (Sep 16); each employee sets their own
        # from My Profile, free text, not just a preset pick.
        "closing": (e.signature_closing or "").strip(),
        # This employee's own logo wins over the company's (Sep 19, Pranshu:
        # "i want to have employee the ability to upload the logo for their
        # signature... rest format of sign remain same") - everything else
        # in this dict is untouched, so swapping the logo alone can't change
        # name/role/email/address/socials/template.
        "logoUrl": (e.signature_logo_url or "").strip() or (company.logo_url if company else "") or "",
        "website": (company.website if company else "") or "",
        "address": ((company.physical_address or company.registered_address) if company else "") or "",
        "companyPhone": (company.main_phone if company else "") or "",
        "companyName": (company.name if company else "") or "",
        "facebookUrl": (company.facebook_url if company else "") or "",
        # Personal, not the company's (Sep 19) - see NexusEmployee.linkedin_url.
        "linkedinUrl": (e.linkedin_url or "").strip(),
        "twitterUrl": (company.twitter_url if company else "") or "",
        "instagramUrl": (company.instagram_url if company else "") or "",
        "accent": (company.signature_color if company else "") or "",
    }


_SCRIPT_FONT = "'Brush Script MT','Segoe Script',cursive"
# The Sep 16 typewriter reveal on the sign-off is gone (Neil, 11/11/2026):
# mail clients strip a pasted <style> block, so it only ever played in our
# own preview, and replayed there on every change.


def _accent(f: dict) -> str:
    """The signature's color: the company's own (Settings > Branding > Email
    Signature) or a sender override's, else Greens green (Neil, 11/11/2026)."""
    import email_theme
    return email_theme.normalize_hex(f.get("accent") or "") or _BRAND_GREEN


def _normalize_url(url: str) -> str:
    """A social URL saved without a scheme (e.g. "linkedin.com/in/x", or an
    employee pasting the wrong thing entirely) renders as a RELATIVE link -
    the browser/mail client resolves it against whatever page the signature
    happens to be copied from, not the real external site (Sep 19: reported
    as the LinkedIn icon in a copied signature pointing at
    "https://dev.nexus.../admin-console/www.linkedin.com/..." instead of
    LinkedIn itself). Defaults a missing scheme to https:// rather than
    silently producing a broken href. Any scheme other than http(s) returns
    '' (no link at all) - the signature is drawn as live HTML in Nexus."""
    url = (url or "").strip()
    if not url:
        return ""
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", url) and not re.match(r"^https?://", url, re.IGNORECASE):
        # "host:port/..." has digits after the colon; anything else is a scheme.
        if not re.match(r"^[^:/]+:\d", url):
            return ""
    if re.match(r"^https?://", url, re.IGNORECASE):
        return url
    return f"https://{url}"


_ICON_PHONE = "☎"   # BLACK TELEPHONE
_ICON_EMAIL = "✉"   # ENVELOPE
# Unicode glyphs, not an <img>/inline <svg> (Sep 19, Pranshu: "icon for phone
# and email instead of 'phone' and 'email'") - a real character renders
# everywhere a signature gets pasted, including classic Win32 Outlook's Word
# engine, which silently drops inline SVG and blocks a remote image by
# default. `color: inherit` so it always matches whatever color the
# surrounding row/line already uses in that template, no per-template icon
# color to keep in sync.


# A spelled-out color, never `inherit`: Outlook on the web drops `inherit` on
# paste and the link turns blue and underlined (checked 11/11/2026).
_LINK_STYLE = "color:#333333;text-decoration:none;"
# Outlook on the web keeps a font and size only on a <div> (not a table cell
# or a span), and only with Keep Source Formatting - each template sits in
# one so its text is Arial 13px there too (checked 11/11/2026).
_WRAP = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#333333;">'


def _phone_text(f: dict) -> str:
    if not f["phone"]:
        return ""
    return f'<span style="color:inherit;font-size:12px;">{_ICON_PHONE}</span>&nbsp;{f["phone"]}'


def _email_text(f: dict) -> str:
    """A live mailto: link (Sep 19: "the email should be responsive...
    if we click on them we should redirect") - text-decoration:none/
    color:inherit so it reads as plain signature text, not a blue web link,
    while still being clickable."""
    if not f["email"]:
        return ""
    return (f'<a href="mailto:{f["email"]}" style="{_LINK_STYLE}">'
            f'<span style="color:inherit;font-size:16px;line-height:12px;">{_ICON_EMAIL}</span>&nbsp;{f["email"]}</a>')


def _website_text(f: dict) -> str:
    """Same live-link treatment for the company URL (Sep 19: "the company
    url also... if we click on them we should redirect") - _normalize_url
    is the same defaulting-to-https:// guard the social icons already use,
    so a URL saved without a scheme still resolves to the real external
    site instead of relative to wherever the signature was pasted."""
    if not f["website"]:
        return ""
    href = _normalize_url(f["website"])
    if not href:
        return f["website"]
    return f'<a href="{href}" style="{_LINK_STYLE}">{f["website"]}</a>'


def _logo_img(f: dict, img_style: str) -> str:
    """The logo <img>, wrapped in a link to the company URL when there is one
    (Sep 19, Pranshu: "keep the relation between the logo and the company
    URL... if any person click on the logo from email it should redirect to
    company URL"). No wrapper at all when there's no website to send anyone
    to - a bare image, same as before this request."""
    if not f["logoUrl"]:
        return ""
    img = f'<img src="{f["logoUrl"]}" alt="" style="{img_style}" />'
    href = _normalize_url(f["website"])
    if href:
        return f'<a href="{href}" style="border:none;">{img}</a>'
    return img


def _social_icons(f: dict) -> str:
    """Small monochrome-brand circular badges (text glyphs, not hosted images -
    stays a real text-based signature, no image blocking). Shown on every
    template, not just the script-style ones (Pranshu, Sep 16).

    The background lives on the <td>, never the <a> - mail/webmail paste
    sanitizers (Outlook Web's included) routinely strip background-color off
    anchor tags to stop spoofed-looking links, which was exactly why the
    badges disappeared once copied into a real compose window even though
    they looked fine in our own preview. Table cells keep their background
    everywhere, so this is the standard "bulletproof" email-HTML pattern."""
    links = [(f["facebookUrl"], "f"), (f["linkedinUrl"], "in"), (f["twitterUrl"], "X"), (f["instagramUrl"], "ig")]
    active = [(u, label) for u, label in ((_normalize_url(url), label) for url, label in links) if u]
    if not active:
        return ""
    cells = "".join(
        f'<td style="background:{_accent(f)};border-radius:50%;text-align:center;" width="22" height="22">'
        f'<a href="{url}" style="color:#ffffff;font-size:10px;font-weight:bold;text-decoration:none;'
        f'display:block;line-height:22px;">{label}</a></td>'
        f'<td style="width:6px;font-size:1px;line-height:1px;">&nbsp;</td>'
        for url, label in active
    )
    return f'<table role="presentation" style="border-collapse:collapse;"><tr>{cells}</tr></table>'


def _role_company_line(f: dict) -> str:
    if f["role"] and f["companyName"]:
        return f'{f["role"]}, {f["companyName"]}'
    return f["role"] or f["companyName"]


# Reorderable detail-row fields (Sep 22 - sender override drag-to-reorder:
# "i should drag and make the layout of template as needed"). Name/logo/
# social/closing keep each template's own fixed position - only this "which
# fields, in what order" group is reorderable, and only for a sender
# override (a directory employee's signature never sets field_order, so
# `_ordered_row_values` falls back to each template's original hardcoded
# order below and renders byte-identical to before this existed).
_ROW_FIELD_RENDERERS = {
    "role": lambda f: f["role"],
    "phone": _phone_text,
    "email": _email_text,
    "website": _website_text,
    "address": lambda f: f["address"],
}


def _ordered_row_values(f: dict, default_order: tuple, field_order=None) -> list:
    """Non-empty rendered values for role/phone/email/website/address/custom
    fields, in `field_order` when given, else `default_order` with any
    custom fields appended at the end (manual signatures' "custom addable
    field", Sep 19 - the original, non-reorderable behavior). An unknown key
    (one this template doesn't offer, or a stale "custom:N" past the end of
    the list) is silently skipped, not an error."""
    extra = f.get("extraFields") or []
    order = list(field_order) if field_order else list(default_order) + [f"custom:{i}" for i in range(len(extra))]
    out = []
    for key in order:
        if key in _ROW_FIELD_RENDERERS:
            v = _ROW_FIELD_RENDERERS[key](f)
        elif key.startswith("custom:"):
            try:
                item = extra[int(key.split(":", 1)[1])]
            except (ValueError, IndexError):
                item = None
            v = f'{item["label"]}: {item["value"]}' if item and item.get("value") else ""
        else:
            v = ""
        if v:
            out.append(v)
    return out


def _closing_line(f: dict, style: str) -> str:
    """Plain (non-script) sign-off line for Classic/Modern/Minimal/Bold -
    those four never rendered `closing` at all (only Sincerely/Kind Regards
    did, in their own script font), so an employee's sign-off silently
    vanished on every other template (Sep 19: "Neither the Sign off value is
    getting copied"). Purely optional here - no fallback default text,
    unlike Sincerely/Kind Regards, since these templates have no closing-word
    identity of their own to fall back to."""
    closing = (f.get("closing") or "").strip()
    return f'<div style="{style}">{closing},</div>' if closing else ""


def _render_classic(f: dict, field_order=None) -> str:
    rows = "".join(
        f'<tr><td style="padding:2px 0;color:#333333;font-size:13px;line-height:18px;">{v}</td></tr>'
        for v in _ordered_row_values(f, ("role", "phone", "email", "website", "address"), field_order)
    )
    logo_cell = (f'<td style="padding-right:14px;vertical-align:top;">'
                 f'{_logo_img(f, "max-height:60px;max-width:160px;")}</td>'
                 if f["logoUrl"] else "")
    social = _social_icons(f)
    social_row = f'<tr><td colspan="2" style="padding-top:8px;">{social}</td></tr>' if social else ""
    closing = _closing_line(f, "color:#333333;padding-bottom:4px;")
    return _WRAP + (
        '<table style="font-family:Arial,Helvetica,sans-serif;font-size:13px;border-collapse:collapse;">'
        f'<tr>{logo_cell}<td style="vertical-align:top;">'
        f'{closing}'
        f'<table style="border-collapse:collapse;"><tr><td style="font-weight:bold;color:#111111;font-size:13px;padding-bottom:2px;">{f["name"]}</td></tr>'
        f'{rows}</table></td></tr>'
        f'{social_row}'
        '</table>'
    ) + '</div>'


def _render_modern(f: dict, field_order=None) -> str:
    contact = " &nbsp;|&nbsp; ".join(_ordered_row_values(f, ("phone", "email", "website"), field_order))
    logo_row = (f'<tr><td colspan="2" style="padding-top:8px;">{_logo_img(f, "max-height:44px;max-width:150px;")}</td></tr>'
                if f["logoUrl"] else "")
    social = _social_icons(f)
    social_row = f'<tr><td colspan="2" style="padding-top:8px;">{social}</td></tr>' if social else ""
    closing = _closing_line(f, "color:#555555;margin-bottom:4px;")
    return _WRAP + (
        f'<table style="font-family:Arial,Helvetica,sans-serif;font-size:13px;border-collapse:collapse;">'
        f'<tr><td style="border-left:3px solid {_accent(f)};padding-left:12px;">'
        f'{closing}'
        f'<div style="font-size:15px;font-weight:bold;color:#111111;">{f["name"]}</div>'
        f'<div style="color:{_accent(f)};font-weight:600;margin:2px 0 6px;">{f["role"]}</div>'
        f'<div style="color:#555555;">{contact}</div>'
        f'</td></tr>{logo_row}{social_row}</table>'
    ) + '</div>'


def _render_minimal(f: dict, field_order=None) -> str:
    line = " &middot; ".join(_ordered_row_values(f, ("role", "phone", "email"), field_order))
    tail = f" &nbsp;-&nbsp; {line}" if line else ""   # a plain hyphen, never an em dash in copy
    social = _social_icons(f)
    social_block = f'<div style="margin-top:4px;">{social}</div>' if social else ""
    closing = _closing_line(f, "font-family:Arial,Helvetica,sans-serif;font-size:12.5px;color:#666666;margin-bottom:3px;")
    return _WRAP + (
        f'{closing}'
        '<div style="font-family:Arial,Helvetica,sans-serif;font-size:12.5px;color:#333333;">'
        f'<span style="font-weight:bold;color:#111111;">{f["name"]}</span>'
        f'{tail}'
        '</div>'
        f'{social_block}'
    ) + '</div>'


def _render_bold(f: dict, field_order=None) -> str:
    logo_cell = (f'<td style="padding-right:16px;">{_logo_img(f, "max-height:52px;max-width:150px;")}</td>'
                 if f["logoUrl"] else "")
    rows = "".join(
        f'<tr><td style="padding:1px 0;color:#444444;font-size:12.5px;line-height:18px;">{v}</td></tr>'
        for v in _ordered_row_values(f, ("phone", "email", "website", "address"), field_order)
    )
    role_span = (f'<span style="color:#eafff2;font-size:12.5px;"> &nbsp;&middot;&nbsp; {f["role"]}</span>'
                 if f["role"] else "")
    social = _social_icons(f)
    social_block = f'<div style="padding-top:8px;">{social}</div>' if social else ""
    closing = _closing_line(f, "color:#666666;font-size:12.5px;padding-bottom:6px;")
    return _WRAP + (
        '<table style="font-family:Arial,Helvetica,sans-serif;border-collapse:collapse;">'
        f'<tr><td style="background:{_accent(f)};padding:10px 14px;border-radius:4px 4px 0 0;" colspan="2">'
        f'<span style="color:#ffffff;font-size:15px;font-weight:bold;">{f["name"]}</span>'
        f'{role_span}'
        '</td></tr>'
        f'<tr><td style="border:1px solid #e2e2e2;border-top:none;padding:10px 14px;" colspan="2">'
        f'{closing}'
        f'<table style="border-collapse:collapse;"><tr>{logo_cell}<td style="vertical-align:top;">'
        f'<table style="border-collapse:collapse;">{rows}</table></td></tr></table>'
        f'{social_block}'
        '</td></tr></table>'
    ) + '</div>'


def _render_sincerely(f: dict, field_order=None) -> str:
    closing = f["closing"] or "Sincerely"
    logo_cell = (f'<td style="padding-right:14px;vertical-align:top;">'
                 f'{_logo_img(f, "max-height:56px;max-width:120px;")}</td>'
                 if f["logoUrl"] else "")
    rows = "".join(
        f'<tr><td style="padding:2px 0;color:#333333;font-size:13px;line-height:18px;">{v}</td></tr>'
        for v in _ordered_row_values(f, ("phone", "email", "website"), field_order)
    )
    social = _social_icons(f)
    social_row = f'<tr><td colspan="2" style="padding-top:10px;">{social}</td></tr>' if social else ""
    role_line = _role_company_line(f)
    return _WRAP + (
        '<table style="font-family:Arial,Helvetica,sans-serif;font-size:13px;border-collapse:collapse;">'
        f'<tr><td colspan="2" style="padding-bottom:8px;"><div style="font-family:{_SCRIPT_FONT};font-size:22px;color:#333333;">{closing},</div></td></tr>'
        f'<tr>{logo_cell}<td style="vertical-align:top;">'
        f'<div style="font-weight:bold;color:#111111;font-size:14px;">{f["name"]}</div>'
        f'<div style="color:{_accent(f)};font-weight:600;margin-bottom:4px;">{role_line}</div>'
        f'<table style="border-collapse:collapse;">{rows}</table>'
        '</td></tr>'
        f'{social_row}'
        '</table>'
    ) + '</div>'


# id -> (label, render fn). Order here is the gallery order shown to employees.
SIGNATURE_TEMPLATES = {
    "classic":   ("Classic", _render_classic),
    "modern":    ("Modern", _render_modern),
    "minimal":   ("Minimal", _render_minimal),
    "bold":      ("Bold", _render_bold),
    "sincerely": ("Sincerely", _render_sincerely),
}
_DEFAULT_TEMPLATE = "classic"
# Kind Regards was folded into Sincerely (Neil, 11/11/2026: near twins); a
# company or override that still says "regards" renders as Sincerely.
_TEMPLATE_ALIASES = {"regards": "sincerely"}


def template_id(tid: str) -> str:
    tid = _TEMPLATE_ALIASES.get(tid or "", tid or "")
    return tid if tid in SIGNATURE_TEMPLATES else _DEFAULT_TEMPLATE


def admin_preview_fields(company, color: str = None) -> dict:
    """Sample fields for the company-wide template picker in Settings - real
    branding, placeholder person data (there's no 'current employee' in an
    admin's company-wide preview, since the choice applies to everyone).
    No closing/LinkedIn here (Sep 19) - both are personal now, so the preview
    just shows each template's own hardcoded default closing line and no
    LinkedIn icon; an employee's real signature fills both from My Profile."""
    domain = ((company.domains or "").split(",")[0].strip() if company and company.domains else "") or "example.com"
    return {
        "name": "Jane Doe", "role": "Job Title", "phone": "(000) 000-0000",
        "email": f"jane.doe@{domain}", "photoUrl": "",
        "closing": "",
        "logoUrl": (company.logo_url if company else "") or "",
        "website": (company.website if company else "") or "",
        "address": ((company.physical_address or company.registered_address) if company else "") or "",
        "companyPhone": (company.main_phone if company else "") or "",
        "companyName": (company.name if company else "") or "",
        "facebookUrl": (company.facebook_url if company else "") or "",
        "linkedinUrl": "",
        "twitterUrl": (company.twitter_url if company else "") or "",
        "instagramUrl": (company.instagram_url if company else "") or "",
        # An unsaved pick from the Settings color box previews before Save.
        "accent": color if color is not None else ((company.signature_color if company else "") or ""),
    }


def admin_preview_templates(company, color: str = None) -> list:
    """Every template pre-rendered with the company's real branding, for the
    Settings picker (backend/routers/hr.py's /entities/{id}/signature-templates)."""
    fields = admin_preview_fields(company, color)
    esc = {k: html_lib.escape(v) if isinstance(v, str) else v for k, v in fields.items()}
    return [{"id": tid, "label": label, "html": render_fn(esc)}
            for tid, (label, render_fn) in SIGNATURE_TEMPLATES.items()]


# Sender template overrides (Settings - Sep 22, Pranshu: "admin should have
# the control to type down the email id for which they want different
# email... all the fields that can be editable and also should have custom
# field addition"). Each group fully replaces the sender's signature content
# - not just its template skin - so it covers a shared mailbox with no Nexus
# employee record exactly as well as a real employee's address whose content
# an admin wants to fully author instead of pulling from the directory.
#
# Global, not per-company (Sep 22, Pranshu: "it will be for all whom email id
# we are adding so it should not be company specific") - a typed-in email can
# belong to any company or none at all, so unlike signature_template (a real
# company-wide default) this doesn't belong on HrEntity. Stored as a single
# row in NexusSetting (existing key-value table, same tier as the HR group
# manager singleton below) rather than a new table - admin-managed, saved
# whole on each edit, no per-row queries needed.
_OVERRIDE_FIELD_KEYS = (
    "name", "role", "phone", "email", "website", "address",
    "companyName", "companyPhone", "logoUrl",
    "facebookUrl", "linkedinUrl", "twitterUrl", "instagramUrl", "closing", "accent",
)
SENDER_OVERRIDES_SETTING_KEY = "signature.sender_overrides"


def get_sender_overrides(db: Session) -> list:
    from models import NexusSetting
    row = db.query(NexusSetting).filter(NexusSetting.key == SENDER_OVERRIDES_SETTING_KEY).first()
    if not row or not row.value:
        return []
    try:
        return json.loads(row.value) or []
    except (TypeError, ValueError):
        return []


def _find_sender_override(email: str, db: Session) -> Optional[dict]:
    """First {id, label, emails, template, fields, customFields, fieldOrder}
    group whose emails list contains this sender's own address (case-
    insensitive) - None if none match. First match wins if an address
    somehow ended up in more than one group, in Settings' list order."""
    email = (email or "").strip().lower()
    if not email:
        return None
    for grp in get_sender_overrides(db):
        if email in (grp.get("emails") or []):
            return grp
    return None


def _render_override_signature(grp: dict) -> dict:
    raw = grp.get("fields") or {}
    fields = {k: (raw.get(k) or "") for k in _OVERRIDE_FIELD_KEYS}
    fields["photoUrl"] = ""
    fields["extraFields"] = [
        {"label": (cf.get("label") or ""), "value": (cf.get("value") or "")}
        for cf in (grp.get("customFields") or [])
    ]
    esc = {
        k: html_lib.escape(v) if isinstance(v, str) else
           [{"label": html_lib.escape(i.get("label", "")), "value": html_lib.escape(i.get("value", ""))} for i in v]
        for k, v in fields.items()
    }
    tid = template_id(grp.get("template"))
    field_order = grp.get("fieldOrder") or None
    html = SIGNATURE_TEMPLATES[tid][1](esc, field_order)
    return {"fields": fields, "html": html, "template": tid}


def _render_signature(e: NexusEmployee, db: Session, template: str = None) -> dict:
    company = db.query(HrEntity).filter(HrEntity.id == e.company).first() if e.company else None
    if template is None:
        override = _find_sender_override(e.work_email, db)
        if override:
            return _render_override_signature(override)
    fields = _signature_fields(e, db)
    esc = {k: html_lib.escape(v) if isinstance(v, str) else v for k, v in fields.items()}
    # Template is a company-wide admin choice (Settings), not personal - an
    # employee's own signature always uses their employer's default, never a
    # per-person pick (Pranshu, Sep 16).
    tid = template_id(template or (company.signature_template if company else ""))
    return {"fields": fields, "html": SIGNATURE_TEMPLATES[tid][1](esc), "template": tid}


def _signature_dict(e: NexusEmployee, db: Session) -> dict:
    rendered = _render_signature(e, db)
    return {
        **rendered,
        "canEditDisplayName": True, "canEditPhone": True,
        "displayNameOverride": e.signature_display_name or "",
        "phoneOverride": e.signature_phone or "",
        "closingOverride": e.signature_closing or "",
        "linkedinOverride": e.linkedin_url or "",
        "logoUrlOverride": e.signature_logo_url or "",
        # Quick-pick presets for the sign-off field (Sep 19) - a convenience
        # that fills the free-text box, not a gate; an employee can still
        # type anything else in it.
        "closingPresets": SIGNATURE_CLOSINGS,
    }


@router.get("/signature")
def my_signature(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _signature_dict(_me(db, user["email"]), db)


class SignatureIn(BaseModel):
    display_name: Optional[str] = None   # e.g. "Sahil" -> "Sam" - name/role/e-mail otherwise always come from the directory
    phone:        Optional[str] = None   # e.g. desk line instead of cell
    closing:      Optional[str] = None   # sign-off line, e.g. "Sincerely" - free text (Sep 19: personal, not admin-set)
    linkedin_url: Optional[str] = None   # personal LinkedIn for the signature's icon row (Sep 19)


def _apply_signature(e: NexusEmployee, body: SignatureIn) -> None:
    if body.display_name is not None:
        e.signature_display_name = body.display_name.strip()[:120]
    if body.closing is not None:
        e.signature_closing = body.closing.strip()[:60]
    if body.linkedin_url is not None:
        e.linkedin_url = body.linkedin_url.strip()[:300]
    if body.phone is not None:
        e.signature_phone = standard(body.phone.strip()[:50], e.country or "")


@router.put("/signature")
def save_my_signature(body: SignatureIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    e = _me(db, user["email"])
    _apply_signature(e, body)
    e.updated_at = _now()
    db.commit()
    return _signature_dict(e, db)


@router.post("/signature/preview")
def preview_my_signature(body: SignatureIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """My Profile's live preview while typing (Neil, 11/11/2026): the same
    render as a save, then rolled back - nothing is stored."""
    e = _me(db, user["email"])
    try:
        _apply_signature(e, body)
        return {"html": _render_signature(e, db)["html"]}
    finally:
        db.rollback()


# Personal signature logo (Sep 19, Pranshu: "i want to have employee the
# ability to upload the logo for their signature. So, ones they change the
# logo it will just change the logo but rest format of sign remain same") -
# same upload/remove shape as /profile/photo above, same avatar bucket, just
# writing e.signature_logo_url instead of e.photo_url. Nothing else in the
# signature (name/role/email/address/socials/template) is touched by this.
@router.post("/signature/logo")
def upload_my_signature_logo(file: UploadFile = File(...),
                             user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    e = _me(db, user["email"])
    ext = _IMAGE_TYPES.get(file.content_type or "")
    if not ext:
        raise HTTPException(400, "Logo must be JPEG, PNG, WebP or GIF")
    data = file.file.read()
    if len(data) > _MAX_AVATAR_BYTES:
        raise HTTPException(400, "Logo must be under 5 MB")
    path = f"{e.id}/signature-logo-{uuid.uuid4()}.{ext}"
    resp = httpx.post(
        f"{_SUPABASE_URL}/storage/v1/object/{_AVATAR_BUCKET}/{path}",
        headers={**_storage_headers(), "Content-Type": file.content_type,
                 "cache-control": "max-age=31536000"},
        content=data, timeout=60,
    )
    if not resp.is_success:
        raise HTTPException(502, f"Storage upload failed: {resp.text[:200]}")
    e.signature_logo_url = f"{_SUPABASE_URL}/storage/v1/object/public/{_AVATAR_BUCKET}/{path}"
    e.updated_at = _now()
    db.commit()
    return _signature_dict(e, db)


@router.delete("/signature/logo")
def remove_my_signature_logo(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Back to the company's own logo - not "no logo"."""
    e = _me(db, user["email"])
    e.signature_logo_url = ""
    e.updated_at = _now()
    db.commit()
    return _signature_dict(e, db)


# ── My documents - sealed e-sign PDFs where I was a party ─────────────────────

@router.get("/documents")
def my_documents(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    refuse_acting(user, "My Documents")   # Neil, 12/29/2026: a person's own papers, as Passwords
    email = user["email"].lower()
    parties = db.query(HrSignParty).filter(HrSignParty.email == email).all()
    # Their envelopes in one read, 300 at a time, and only what the list
    # shows (People review, 12/29/2026: it was one read per party row).
    R = HrSignRequest
    ids = list(dict.fromkeys(p.request_id for p in parties))
    reqs = {}
    for i in range(0, len(ids), 300):
        for row in (db.query(R.id, R.title, R.created_by, R.completed_at, R.status, R.final_pdf_path)
                    .filter(R.id.in_(ids[i:i + 300])).all()):
            reqs[row.id] = row
    out, seen = [], set()
    for p in parties:
        if p.request_id in seen:
            continue
        seen.add(p.request_id)
        req = reqs.get(p.request_id)
        if not req or req.status != "completed" or not req.final_pdf_path:
            continue
        out.append({"requestId": req.id, "title": req.title, "from": req.created_by,
                    "completedAt": req.completed_at, "signedByMe": p.status == "signed"})
    # HR letters I requested (hr_letters.py, Oct 27 2026): signed by the
    # company alone, so I am not a party - they are mine all the same.
    for req in _my_letter_envelopes(db, email):
        if req.id not in seen:
            seen.add(req.id)
            out.append({"requestId": req.id, "title": req.title, "from": req.created_by,
                        "completedAt": req.completed_at, "signedByMe": False})
    return sorted(out, key=lambda x: x["completedAt"] or "", reverse=True)


def _my_letter_envelopes(db: Session, email: str, rid: str = "") -> list:
    """The sealed envelopes of the HR letters issued to me."""
    from models import HrLetterRequest
    q = db.query(HrLetterRequest).filter(HrLetterRequest.employee_email == email,
                                         HrLetterRequest.status == "issued",
                                         HrLetterRequest.sign_request_id != "")
    if rid:
        q = q.filter(HrLetterRequest.sign_request_id == rid)
    ids = [r.sign_request_id for r in q.all()]
    if not ids:
        return []
    return (db.query(HrSignRequest).filter(HrSignRequest.id.in_(ids), HrSignRequest.link_kind == "hr_letter",
                                           HrSignRequest.status == "completed").all())


# ── Directory card (hover profiles) - safe subset, any signed-in user ────────

def _person_name(e) -> str:
    """How a person is named across the app. Prefers the Entra/Teams
    displayName, which is what colleagues recognize - first+last silently drops
    middle names, so "Sagar Kumar Shoundik" in Teams read as "Sagar Shoundik"
    here. Empty until an M365 sync has run, hence the fallback."""
    return (e.display_name or "").strip() or f"{e.first_name} {e.last_name}".strip() or e.work_email


def may_see_externals(user: dict, db: Session) -> bool:
    """Who may see guests' and externals' addresses (Sep 22, 2026): an
    external's work email is the personal address they were invited with, so
    only callers who can assign work to them - managers and above, or an
    editor-or-better Tasks grant - or who raise tickets for them: an
    editor-or-better Tickets grant, never a guest's (Neil, 12/31/2026). Not
    ticket_roles.can_work_queue: under `legacy` desk access that is anyone with
    a Tasks Viewer grant. The directory and the person card share it."""
    import auth
    return (int(user.get("level") or 0) >= auth._LEVELS["manager"]
            or auth._module_level(user["email"], "tasks", db) >= auth._MODULE_LEVEL_RANK["editor"]
            or (not user.get("external")
                and auth._module_level(user["email"], "tickets", db) >= auth._MODULE_LEVEL_RANK["editor"]))


@router.get("/directory")
def people_directory(include_external: bool = False,
                     user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The curated Nexus People list (nexus_employees) as a name+email picker -
    NOT the ~150-account M365 GAL. Any signed-in user can call it (same shape as
    /roles/directory), so modules like Item Management can assign to real Nexus
    people. Only people with a work email are included (assignment/notification
    needs a mailbox); offboarded staff are excluded.

    Cached (cache.py): every picker app-wide loads this list on mount, and it
    only changes on HR edits/M365 sync - the single hottest read for its rate
    of change.

    COMPANY WALL (Aug 2026): this is the one picker every module uses, so it is
    the primary tenant choke point - once the walls are armed, a caller sees only
    people in their own companies (auth.company_scope), which is what stops
    cross-company task assignment, @mentions, followers and watchers at the
    source. The cache key carries the caller's company set; employee/entity edits
    flush the whole namespace (cache._WATCHED), and a scope change moves the caller
    to a different key, so per-wall caching stays correct. Walls off (or a Global
    Admin) → scope None → the old single 'all' list, unchanged.

    `include_external=true` adds guest/external identities, each flagged
    `external: true`. Off by default, because this list is what every picker in
    the app loads: an external belongs in a task's Assignee and Collaborators
    (Sagar, Sept 2 2026 - they do the work), not in an approver list, a service
    desk agent list or an HR picker. Callers opt in one at a time.

    Who may see externals (Sep 22, 2026): an external's "work email" is the
    personal address they were invited with (often Gmail), so the opt-in is
    honored only for callers who can actually assign work to them - managers
    and above, or anyone with an editor-or-better grant on Tasks or Tickets.
    Everyone else gets the same list as if they had not asked (Neil's
    security-debt list: the whole company could pull those addresses)."""
    import cache, auth
    if include_external and not may_see_externals(user, db):
        include_external = False
    scope = auth.company_scope(user, db)
    # An Administrator (walled once the switch is on) still sees the people with
    # no company - the guests / externals they manage and untagged People
    # rows are shared (auth.AdminScope; the key says so).
    key = auth.scope_key(scope)
    blank_ok = auth.admits_blank(scope)
    # Separate cache entry: the two lists differ in content, and the default one
    # must never be served an externals-included payload.
    if include_external:
        key += "+ext"
    cached = cache.people_directory.get(key)
    if cached is not None:
        return cached
    # External users (Aug 17) are excluded by default: guest/external identities
    # stay out of people pickers, assignment lists and every org-wide people
    # surface built on this directory unless the caller asks for them.
    # NULL-safe: legacy rows have no identity_type, and `notin_` alone would
    # silently drop them too.
    from sqlalchemy import or_, false
    q = (db.query(NexusEmployee)
              .filter(NexusEmployee.status != "offboarded")
              .filter(NexusEmployee.work_email != ""))
    if not include_external:
        q = q.filter(or_(NexusEmployee.identity_type.is_(None),
                         NexusEmployee.identity_type.notin_(("guest", "external"))))
    if scope is not None:
        # Company wall: only people in the caller's companies; fail closed if none.
        blank = or_(NexusEmployee.company.is_(None), NexusEmployee.company == "")
        if blank_ok:
            q = q.filter(or_(NexusEmployee.company.in_(list(scope)), blank) if scope else blank)
        else:
            q = q.filter(NexusEmployee.company.in_(list(scope))) if scope else q.filter(false())
    rows = q.order_by(NexusEmployee.first_name, NexusEmployee.last_name).all()
    # company is the ENTITY ID on the employee row; resolve the display name once
    # so pickers can offer company/department filters without an HR-gated call.
    ent_names = {en.id: en.name for en in db.query(HrEntity).all()}
    # The tier mark beside the name (Neil, 11/02/2026) - auth.tier_of, one query.
    tiers = auth.tiers_by_email(db)
    # Each person's clock and working hours (11/13/2026) - three short contact
    # fields, so a picker can say "It is 9:40 PM for Priya" before work is
    # handed over. The zone is the one they set, else the state / country
    # guess; '' when nothing says.
    from routers.directory import picker_zone
    out = [{"email": e.work_email, "name": _person_name(e), "photoUrl": e.photo_url or "",
            "timeZone": picker_zone(e), "workStart": e.work_start or "", "workEnd": e.work_end or "",
            "company": e.company or "", "companyName": ent_names.get(e.company or "", ""),
            "department": e.department or "", "title": e.job_title or "",
            "tier": tiers.get((e.work_email or "").lower(), ""),
            # Flagged, not silently mixed in - a picker that offers externals
            # should be able to say which ones they are.
            "external": (e.identity_type or "") in ("guest", "external")}
           for e in rows]
    cache.people_directory.set(key, out)
    return out


@router.get("/person")
def person_card(q: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Outlook-style contact card by name or email: name, title, department,
    photo - never personal/comp data. Powers hover cards on notifications etc."""
    q = (q or "").strip().lower()
    if len(q) < 2:
        raise HTTPException(400, "q too short")
    match = None
    # The company wall, exactly as /myhr/directory applies it (People review,
    # 11/11/2026): a hover card never names someone the caller's pickers hide.
    import auth
    from sqlalchemy import false, or_
    # Someone with no work address yet (a hire with no account) is in no
    # picker, so not here either - and only the fields the card and the match
    # read, never the whole record (People review, 12/29/2026).
    E = NexusEmployee
    pq = (db.query(E.work_email, E.first_name, E.last_name, E.display_name, E.identity_type,
                   E.job_title, E.department, E.photo_url, E.location, E.status)
            .filter(E.status != "offboarded").filter(E.work_email != ""))
    scope = auth.company_scope(user, db)
    if scope is not None:
        blank = or_(NexusEmployee.company.is_(None), NexusEmployee.company == "")
        if auth.admits_blank(scope):
            pq = pq.filter(or_(NexusEmployee.company.in_(list(scope)), blank) if scope else blank)
        else:
            pq = pq.filter(NexusEmployee.company.in_(list(scope))) if scope else pq.filter(false())
    # Guests and externals follow the directory's rule (People pass,
    # 11/16/2026): their "work email" is a personal address, so a caller who
    # may not see externals finds one only by the exact address they already
    # have - never by a name or a piece of an address (q=gmail.com).
    hide_ext = not may_see_externals(user, db)
    # An address is looked up by itself first: an exact address always won,
    # and a hover over one need not read everybody. Anything else - a name,
    # a piece of an address - is matched over the list as before.
    if "@" in q:
        match = pq.filter(func.lower(E.work_email) == q).first()
    for e in ([] if match else pq.all()):
        if hide_ext and (e.identity_type or "") in ("guest", "external") and q != (e.work_email or "").lower():
            continue
        # Both spellings are searchable: people type the Teams name they see,
        # but older links and emails still carry the first+last form.
        names = {f"{e.first_name} {e.last_name}".strip().lower(), _person_name(e).lower()} - {""}
        if q == (e.work_email or "").lower() or q in names:
            match = e
            break
        if match is None and (any(q in n for n in names) or q in (e.work_email or "").lower()):
            match = e
    if not match:
        raise HTTPException(404, "No matching person")
    return {"name": _person_name(match),
            "jobTitle": match.job_title, "department": match.department,
            "photoUrl": match.photo_url, "workEmail": match.work_email,
            "location": match.location, "status": match.status,
            # The tier mark after the name on the hover card (Neil, 11/02/2026).
            "tier": auth.tier_for(match.work_email or "", db)}


# ── My equipment - items assigned / checked out to me ────────────────────────

@router.get("/assets")
def my_assets(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    email = user["email"].lower()
    assignments = (db.query(ItemAssignment)
                   .filter(func.lower(ItemAssignment.assignee_email) == email,
                           ItemAssignment.status == "active")
                   .order_by(ItemAssignment.accepted_at.desc()).all())
    checkouts = (db.query(ItemCheckout)
                 .filter(func.lower(ItemCheckout.requested_by_email) == email,
                         ItemCheckout.status.in_(["approved", "allocated", "pending_receipt"]))
                 .order_by(ItemCheckout.created_at.desc()).all())
    def due_of(c):
        start = c.allocated_at or c.created_at
        if not start or c.status != "allocated":
            return ""
        try:
            return (datetime.fromisoformat(start.replace("Z", "+00:00"))
                    + timedelta(days=c.days or 1)).strftime("%Y-%m-%d")
        except Exception:
            return ""
    return {
        "assignments": [{"item": a.item_name, "since": (a.accepted_at or "")[:10]} for a in assignments],
        "checkouts": [{"item": c.item_name, "status": c.status, "due": due_of(c)} for c in checkouts],
    }


# ── Ask HR - employee requests (document updates, profile changes, questions) ─
# A ticket now (Neil, Oct 27 2026): filed into the company's confidential HR
# desk - hr_tickets.py / ticket_confidential.py. The routes and payloads are
# the ones My HR always used, so a page loaded before the release still works.


class AskHrIn(BaseModel):
    type: str = "document"
    message: str
    attachment_path: Optional[str] = ""
    attachment_name: Optional[str] = ""


@router.post("/requests/attachment")
def upload_request_attachment(file: UploadFile = File(...),
                              user: dict = Depends(get_current_user)):
    """An older page's staged file - the private hr-docs bucket, copied onto
    the ticket when the request is filed (hr_tickets.file_ask_hr). The current
    form attaches through the ticket upload path instead."""
    refuse_acting(user, "Ask HR")
    data = file.file.read()
    if len(data) > 15 * 1024 * 1024:
        raise HTTPException(400, "File too large (max 15 MB)")
    import re as _re
    safe = _re.sub(r"[^a-zA-Z0-9._-]", "_", file.filename or "document")
    path = f"self-requests/{user['email'].lower()}/{uuid.uuid4()}-{safe}"
    resp = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/{_DOC_BUCKET}/{path}",
                      headers={**_storage_headers(), "Content-Type": file.content_type or "application/octet-stream"},
                      content=data, timeout=60)
    if not resp.is_success:
        raise HTTPException(502, f"Storage upload failed: {resp.text[:200]}")
    return {"path": path, "name": file.filename or safe}


@router.post("/requests")
def create_request(body: AskHrIn, background_tasks: BackgroundTasks,
                   user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Files the request as a confidential HR ticket through
    tickets.file_ticket. The answer keeps the old Ask HR fields (id, type,
    message, status) and adds the ticket's (`ticketId`, `code`, `ticket`)."""
    # Never while acting as someone (Neil, 12/29/2026): the request would be
    # filed in their name, and what they asked HR is theirs alone.
    refuse_acting(user, "Ask HR")
    import hr_tickets
    import ticket_confidential
    from models import TaskTicket
    _me(db, user["email"])   # an HR record is still needed to ask HR
    t = hr_tickets.file_ask_hr(db, user, body.type, body.message, background_tasks,
                               attachment_path=body.attachment_path or "",
                               attachment_name=body.attachment_name or "")
    row = ticket_confidential.include(db.query(TaskTicket)).filter(TaskTicket.id == t["id"]).first()
    return {**hr_tickets.ser_ticket(row, None, []), "ticket": t}


@router.get("/requests")
def my_requests(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """My HR tickets with their status, then my Earlier Requests (the old
    Ask HR rows, read-only) - one list; `source` ("ticket" | "earlier") tells
    them apart."""
    refuse_acting(user, "Ask HR")   # confidential, like their documents
    import hr_tickets
    return hr_tickets.my_requests(db, user["email"])


# ── My paystubs - comp documents HR uploaded for me (kind="paystub") ─────────

@router.get("/paystubs")
def my_paystubs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    refuse_acting(user, "Pay")   # Neil, 12/29/2026: pay is never opened through Act As
    e = _me(db, user["email"])
    rows = (db.query(HrDocument)
            .filter(HrDocument.employee_id == e.id, HrDocument.kind == "paystub")
            .order_by(HrDocument.created_at.desc()).all())
    return [{"id": d.id, "name": d.file_name, "createdAt": d.created_at} for d in rows]


@router.get("/paystubs/{did}/download")
def download_my_paystub(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    refuse_acting(user, "Pay")
    e = _me(db, user["email"])
    row = (db.query(HrDocument)
           .filter(HrDocument.id == did, HrDocument.employee_id == e.id,
                   HrDocument.kind == "paystub").first())
    if not row:
        raise HTTPException(404, "Paystub not found")
    resp = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/sign/{_DOC_BUCKET}/{row.storage_path}",
                      headers=_storage_headers(), json={"expiresIn": 300}, timeout=20)
    if not resp.is_success:
        raise HTTPException(502, "Could not create download link")
    return {"url": f"{_SUPABASE_URL}/storage/v1{resp.json()['signedURL']}", "expiresIn": 300}


@router.get("/documents/{rid}/download")
def download_my_document(rid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Party-scoped download: you get the sealed PDF only for envelopes you were
    part of - no hr grant needed (it's your own document) - or for an HR
    letter issued to you (hr_letters.py), which only the company signs."""
    refuse_acting(user, "My Documents")
    email = user["email"].lower()
    party = (db.query(HrSignParty)
             .filter(HrSignParty.request_id == rid, HrSignParty.email == email).first())
    if not party and not _my_letter_envelopes(db, email, rid):
        raise HTTPException(403, "This document isn't yours")
    req = db.query(HrSignRequest).filter(HrSignRequest.id == rid).first()
    if not req or req.status != "completed" or not req.final_pdf_path:
        raise HTTPException(404, "No completed document")
    resp = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/sign/{_DOC_BUCKET}/{req.final_pdf_path}",
                      headers=_storage_headers(), json={"expiresIn": 300}, timeout=20)
    if not resp.is_success:
        raise HTTPException(502, "Could not create download link")
    _log(db, rid, "downloaded", f"by {user['email']} (self-service)")
    # A sealed PDF with a sensitive field (a federal form's SSN or bank
    # number) is audited each time it is opened (Neil, 11/02/2026) - the same
    # event the Nexus Sign routes write (People review, 12/29/2026).
    _note_final_view(db, req, user["email"], party_id=party.id if party else "")
    db.commit()
    return {"url": f"{_SUPABASE_URL}/storage/v1{resp.json()['signedURL']}", "expiresIn": 300}


# ── my Egnyte documents (Aug 10 - Neil's "wire Contractor Documents to their
# My Documents"; Sep 10 - widened to every folder under the person, keeping
# Egnyte's own folder shape rather than one flattened list). Read-only: the
# employee sees and downloads everything under their OWN person folder
# (people.person-folder), grouped by subfolder exactly as Egnyte has it,
# except the subfolders named in people.my-documents-excluded-subfolder-names
# (Confidential etc) - see egnyte_wiring.list_person_document_groups /
# is_excluded_path. Download goes through here rather than /egnyte/file so
# the server checks the path is inside the caller's own resolved folder and
# not inside a hidden one.

@router.get("/egnyte-documents")
def my_egnyte_documents(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    refuse_acting(user, "My Documents")
    import cache
    import egnyte_wiring as wiring
    from services import egnyte as svc
    if not svc.configured():
        return {"available": False}
    try:
        emp = _me(db, user["email"])
    except HTTPException:
        return {"available": False}

    # Cached per person (cache.myhr_egnyte_docs, single-flight): resolving the
    # folder walks the Egnyte tree one segment at a time and then lists every
    # subfolder - measured at ~19 s on dev, on every My HR visit (Sep 29).
    # "Not available yet" is cached too, so a person without a folder doesn't
    # pay the walk on every visit either.
    # 12/02/2026: and kept in the database for hours (egnyte_docs_cache) - the
    # per-worker three minutes alone spent Egnyte's 1,000 calls a day.
    import egnyte_docs_cache

    def walk():
        res = wiring.resolve_person_folder("people.person-folder", emp, db)
        if not res["folder"]:
            return {"available": False}
        groups = wiring.list_person_document_groups(res["folder"])
        if groups is None:
            return {"available": False}     # folder not created yet - show nothing
        return {"available": True, "folder": res["folder"], **groups}

    def load():
        kept = egnyte_docs_cache.get(user["email"])
        if kept is not None:
            return kept
        with svc.watch() as seen:
            out = walk()
        if not seen["trouble"]:
            egnyte_docs_cache.put(user["email"], out)
        else:
            # Why a listing was not kept (12/02/2026: none were on prod) - status codes only.
            print(f"[egnyte-docs] not kept: {seen['calls']} calls, Egnyte answered {seen['statuses']}")
        return out
    return cache.myhr_egnyte_docs.get_or_load(user["email"].lower(), load)


@router.get("/handbook")
def my_handbook(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The Employee Handbook folder's files, for a California employee (Neil,
    12/02/2026). Everyone else gets an empty list - never a 403 that says the
    handbook exists. Each file opens through /myhr/egnyte-documents/file."""
    import employee_handbook
    try:
        emp = _me(db, user["email"])
    except HTTPException:
        return {"available": True, "files": []}
    files = employee_handbook.files_for(db, emp)
    return {"available": files is not None, "files": files or []}


def _egnyte_bytes(svc, path: str) -> bytes:
    """The file, with a refusal from Egnyte answered the way /egnyte/file
    answers it (routers/egnyte._call: a file that is gone 404, busy 429, slow
    504) - it was a bare 500 (People review, 12/29/2026). Egnyte turning OUR
    key away is a 424, never a 401: the app reads a 401 as a dead sign-in."""
    try:
        return svc.read_file(path)
    except svc.EgnyteError as exc:
        words = {401: "Nexus could not sign in to Egnyte - tell IT.",
                 403: "Egnyte did not allow that file to be opened.",
                 404: "That file is no longer in Egnyte - reload to see what is there now.",
                 429: "Egnyte is busy just now - try again in a minute."}
        raise HTTPException(424 if exc.status == 401 else exc.status,
                            words.get(exc.status, "Could not get that file from Egnyte - try again in a moment."))
    except httpx.TimeoutException:
        raise HTTPException(504, "Egnyte did not answer in time - try again in a moment.")
    except httpx.HTTPError:
        raise HTTPException(502, "Could not reach Egnyte just now - try again in a moment.")


def _file_disposition(disposition: str, name: str) -> str:
    """A header value must be Latin-1: a file name with an en dash, a curly
    quote or letters from another alphabet failed the whole download.
    filename= carries the plain letters, filename*= (RFC 6266) the real name -
    as documents._content_disposition does."""
    name = (name or "download").replace('"', "")
    plain = name.encode("ascii", "ignore").decode("ascii").strip()
    if not plain.rsplit(".", 1)[0].strip():
        plain = "download" + plain      # no plain letters at all: keep the ending
    return f'{disposition}; filename="{plain}"; filename*=UTF-8\'\'{quote(name)}'


@router.get("/egnyte-documents/file")
def my_egnyte_document_file(path: str, inline: bool = False, user: dict = Depends(get_current_user),
                            db: Session = Depends(get_db)):
    import egnyte_wiring as wiring
    from services import egnyte as svc
    from fastapi import Response
    from routers.egnyte import preview_type
    if not svc.configured():
        raise HTTPException(503, "Egnyte is not connected")
    emp = _me(db, user["email"])
    want = svc.norm(path)
    # The Employee Handbook's files are read here too (12/02/2026), for the
    # people who may see the handbook and nobody else (employee_handbook.may_read).
    import employee_handbook
    if not employee_handbook.may_read(db, emp, want):
        # Their own folder is not opened through Act As (Neil, 12/29/2026);
        # the handbook above is the company's and stays readable.
        refuse_acting(user, "My Documents")
        res = wiring.resolve_person_folder("people.person-folder", emp, db)
        folder = res["folder"]
        if not folder or not want.startswith(svc.norm(folder) + "/") or wiring.is_excluded_path(folder, want):
            raise HTTPException(403, "That file is not in your documents folder")
    content = _egnyte_bytes(svc, want)
    name = want.rsplit("/", 1)[-1] or "download"
    # inline=true asks to VIEW rather than download - same allowlist as
    # /egnyte/file (PDFs, images, text) so a non-allowlisted type still
    # forces a download instead of the browser guessing at content type.
    kind = preview_type(name) if inline else None
    disposition = "inline" if kind else "attachment"
    return Response(
        content=content,
        media_type=kind or "application/octet-stream",
        headers={"Content-Disposition": _file_disposition(disposition, name),
                 "X-Content-Type-Options": "nosniff",
                 "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox"},
    )
