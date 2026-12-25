"""Merge-field ({{token}}) resolution - Documents module (Phase 4).

Deliberately a DUPLICATE of routers/esign.py's _merge_data(), not an import
from it and not a refactor of esign.py to call this module. esign.py's
send/finalize path is a production ESIGN/UETA compliance flow; this function
is small (~35 lines) and self-contained, so duplicating it costs little and
touching esign.py for a reuse tidiness gain isn't worth the regression risk.

Known inherited quirks, kept intentionally to stay behaviorally identical to
e-sign's merge resolution: `salary` has no model column and only resolves via
`overrides`; `manager` resolves to `manager_email` (a raw string), not a
display name looked up on another employee row.
"""
import re
from datetime import datetime, timezone
from sqlalchemy.orm import Session

from models import NexusEmployee, HrCandidate, HrEntity


# ── Variable taxonomy ────────────────────────────────────────────────────────
# A variable name is dotted: a group, then the field within it -
# `principal.amount`, `agreement.date`, `place.execution`. The convention is
# what makes a library of 15-60 templates legible; a flat soup of
# `amount2`/`amt_final` is what it exists to prevent.
#
# Single-segment names stay valid: every built-in resolved above is one
# (`full_name`, `company`, `today`), and templates already in the library use
# them. Both forms are accepted; only the shape is enforced, never the
# vocabulary, so a department can name a group this code has never heard of.
TOKEN_RE = re.compile(r"[a-z0-9_]+(?:\.[a-z0-9_]+)*")
_MAX_TOKEN_LEN = 80


def is_valid_token(token: str) -> bool:
    t = (token or "").strip()
    return bool(t) and len(t) <= _MAX_TOKEN_LEN and TOKEN_RE.fullmatch(t) is not None


def token_group(token: str) -> str:
    """The part before the first dot - what a variable library groups by.
    An undotted built-in belongs to the implicit "general" group."""
    return token.split(".", 1)[0] if "." in (token or "") else "general"


def group_label(group: str) -> str:
    """The group as a person reads it: `party_a` -> "Party A"."""
    return " ".join(w[:1].upper() + w[1:] for w in str(group or "").split("_") if w) or "Other"


# Variables about the TEMPLATE ITSELF. The system knows every one of these, so
# nobody should be typing them into a wizard: asking someone for the template's
# own version number is precisely the manual work this module exists to remove,
# and a hand-typed version is one that can be wrong. Resolved from the template
# row at generation time, and skipped by the required-field guard.
TEMPLATE_PREFIX = "template."


def is_auto_token(token: str) -> bool:
    return str(token or "").startswith(TEMPLATE_PREFIX)


def template_merge_data(template) -> dict:
    """The `template.*` variables, read off the template row."""
    if template is None:
        return {}
    return {
        "template.name": template.name or "",
        "template.version": str(template.version or 1),
        "template.last_updated": (template.updated_at or template.created_at or "")[:10],
        "template.owner_department": template.department or "",
    }


# The variables this module resolves on its own, with the labels a person
# browsing the library reads. Their tokens are deliberately NOT renamed into
# the dotted taxonomy: templates in the library already use them, and renaming
# would break every one of those documents for a cosmetic gain. They are
# GROUPED for display instead, which is what the taxonomy is actually for.
BUILTIN_VARIABLES = [
    ("full_name", "Full name", "Person"),
    ("first_name", "First name", "Person"),
    ("last_name", "Last name", "Person"),
    ("email", "Email", "Person"),
    ("work_email", "Work email", "Person"),
    ("personal_email", "Personal email", "Person"),
    ("phone", "Phone", "Person"),
    ("job_title", "Job title", "Person"),
    ("department", "Department", "Person"),
    ("start_date", "Start date", "Person"),
    ("location", "Location", "Person"),
    ("employee_code", "Employee code", "Person"),
    ("manager", "Manager", "Person"),
    ("salary", "Salary", "Person"),
    ("preferred_name", "Preferred name", "Person"),
    ("address", "Current address", "Person"),
    ("permanent_address", "Permanent address", "Person"),
    ("company", "Company", "Company"),
    ("company_legal", "Company legal name", "Company"),
    ("company_address", "Company address", "Company"),
    ("signatory", "Company signatory", "Company"),
    ("hr_contact", "Company HR contact", "Company"),
    ("today", "Today's date", "Document"),
    # HR packets (Oct 14) - filled from what HR picks when a packet starts
    # (the role, pay, timings and job description) and from the event.
    ("employment_type", "Employment type", "HR Packet"),
    ("supervisor", "Supervisor", "HR Packet"),
    ("offer_expires", "Offer expires", "HR Packet"),
    ("work_schedule", "Work schedule (hours and days)", "HR Packet"),
    ("work_hours", "Work hours", "HR Packet"),
    ("work_days", "Work days", "HR Packet"),
    ("effective_date", "Effective date", "HR Packet"),
    ("old_title", "Previous title", "HR Packet"),
    ("new_title", "New title", "HR Packet"),
    ("old_role", "Previous role", "HR Packet"),
    ("new_role", "New role", "HR Packet"),
    ("change_type", "Change type", "HR Packet"),
    ("responsibilities", "Responsibilities", "HR Packet"),
    # Worked out from the pay before and the new pay (Neil, 12/10/2026).
    ("previous_salary", "Previous pay (promotion)", "HR Packet"),
    ("pay_increase", "Pay increase (promotion)", "HR Packet"),
    # One letter for a promotion, a role change and a pay change (Neil, 12/15/2026).
    ("change_line", "The change in one sentence (promotion / pay change)", "HR Packet"),
    ("pay_change_line", "Pay change in one sentence (promotion / pay change)", "HR Packet"),
    # The role's duties, written once on the role (Neil, Oct 22) - one Job
    # Description document serves every role.
    ("role_description", "Role description (duties, from the role)", "HR Packet"),
    ("last_day", "Last day", "HR Packet"),
    ("separation_type", "Separation type", "HR Packet"),
    # The offer (Neil, Oct 14): what HR answers when they make it - whether
    # the person is hired as an employee or a contractor, where they work.
    ("worker_type", "Hired as (Employee / Contractor)", "HR Packet"),
    ("work_location", "Primary work location", "HR Packet"),
    ("work_country", "Country of work", "HR Packet"),
    # One offer letter for everyone (Neil, 12/24/2026: "just make it dynamic
    # letter"): the words that differ between an employee and a contractor.
    ("offer_title", "Offer title (employment / contractor)", "HR Packet"),
    ("hired_as", "Hired as, in full (Full-Time Employee / Independent Contractor)", "HR Packet"),
    ("amount_label", "The word for their pay (Base Pay / Fee)", "HR Packet"),
    ("terms_word", "The word for their terms (employment / engagement)", "HR Packet"),
    ("signature_label", "Signature caption (Employee / Contractor)", "HR Packet"),
    ("job_description_line", "Job description sentence (only when the offer carries one)", "HR Packet"),
    # The emergency contact every hiring packet asks for (Oct 14).
    ("emergency_name", "Emergency contact name", "HR Packet"),
    ("emergency_relationship", "Emergency contact relationship", "HR Packet"),
    ("emergency_phone", "Emergency contact phone", "HR Packet"),
    # Whoever the packet's signing order puts in a signer slot: {{signer.company}}
    # prints the name of the person who actually signs for the company.
    ("signer.company", "Signer - company (name)", "Signers"),
    ("signer.company.title", "Signer - company (title)", "Signers"),
    ("signer.manager", "Signer - manager (name)", "Signers"),
    # About the template itself - filled by the system, never asked for.
    ("template.name", "Template name", "Template"),
    ("template.version", "Template version", "Template"),
    ("template.last_updated", "Template last updated", "Template"),
    ("template.owner_department", "Template owner department", "Template"),
]


# WHEN each built-in gets its value, which is what a template author needs to
# know ("does HR have to type the hire's first name?" - no). Keyed by the
# BUILTIN_VARIABLES group, with the HR Packet group split by the moment that
# fills it. Tokens are unchanged; this is display only.
_WHEN_BY_GROUP = {"Person": "person", "Company": "company", "Document": "document",
                  "Template": "document", "Signers": "signers", "HR Packet": "offer"}
_WHEN_BY_TOKEN = {
    "emergency_name": "person", "emergency_relationship": "person", "emergency_phone": "person",
    "effective_date": "promotion", "old_title": "promotion", "new_title": "promotion",
    "old_role": "promotion", "new_role": "promotion", "change_type": "promotion",
    "responsibilities": "promotion", "change_line": "promotion", "pay_change_line": "promotion",
    "previous_salary": "promotion", "pay_increase": "promotion",
    "last_day": "separation", "separation_type": "separation",
}


def builtin_when(token: str, group: str) -> str:
    """person | company | offer | promotion | separation | signers | document."""
    return _WHEN_BY_TOKEN.get(token) or _WHEN_BY_GROUP.get(group, "document")


def resolve_merge_data(db: Session, employee_id: str = "", candidate_id: str = "",
                        entity_id: str = "", overrides: dict = None, template=None,
                        custom_hr_only: bool = True) -> dict:
    """Merge dict for {{token}} resolution. Subject person + company + the
    template's own metadata + overrides (overrides win - e.g. salary is typed
    in by the caller, never read from a compensation column).

    The person's More Details fields resolve as {{custom.<field_key>}}
    (hr_custom_fields.py, Oct 27 2026); HR Only ones only when
    `custom_hr_only` - the caller says whether the reader is HR for them."""
    data = {"today": datetime.now(timezone.utc).strftime("%B %d, %Y")}
    data.update(template_merge_data(template))
    if employee_id:
        e = db.query(NexusEmployee).filter(NexusEmployee.id == employee_id).first()
        if e:
            personal = e.personal if isinstance(getattr(e, "personal", None), dict) else {}
            data.update({
                "first_name": e.first_name, "last_name": e.last_name,
                "full_name": f"{e.first_name} {e.last_name}".strip(),
                "preferred_name": personal.get("preferredName") or "",
                "email": e.work_email or e.personal_email, "work_email": e.work_email,
                "personal_email": e.personal_email, "phone": e.phone,
                "job_title": e.job_title, "department": e.department,
                "start_date": e.start_date, "location": e.location,
                "employee_code": e.employee_code, "manager": e.manager_email,
                "address": personal.get("currentAddress") or "",
                "permanent_address": personal.get("permanentAddress") or "",
            })
            import hr_custom_fields
            data.update(hr_custom_fields.merge_values(db, e, include_hr_only=custom_hr_only))
    if candidate_id:
        c = db.query(HrCandidate).filter(HrCandidate.id == candidate_id).first()
        if c:
            data.update({
                "first_name": c.first_name, "last_name": c.last_name,
                "full_name": f"{c.first_name} {c.last_name}".strip(),
                # A candidate's email is their personal one (Oct 23: a "Personal
                # Email" blank never prints a work email - empty stays unfilled).
                "email": c.email, "personal_email": c.email, "phone": c.phone, "job_title": c.role_title,
                "department": c.department, "start_date": c.expected_start,
            })
    if entity_id:
        en = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
        if en:
            # physical_address first: since the Sep 22 address split the
            # legacy registered_address is often blank (esign._merge_data
            # already reads it this way).
            data.update({"company": en.name, "company_legal": en.legal_name or en.name,
                         "company_address": getattr(en, "physical_address", "") or en.registered_address,
                         "signatory": en.signatory})
            hr_email = (getattr(en, "hr_contact_email", "") or "").strip().lower()
            if hr_email and db is not None:
                hr = db.query(NexusEmployee).filter(NexusEmployee.work_email == hr_email).first()
                data["hr_contact"] = (f"{hr.first_name} {hr.last_name}".strip() if hr
                                      else hr_email.split("@")[0].replace(".", " ").title())
    for k, v in (overrides or {}).items():
        if isinstance(v, (str, int, float)) and is_valid_token(str(k)):
            data[str(k)] = str(v)
    return {k: str(v) for k, v in data.items() if v}
