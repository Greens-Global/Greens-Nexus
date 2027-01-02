"""HR life events through Nexus Sign (Neil/Pranshu call, Oct 8): the hiring
packet first, promotion and separation on the same engine.

    HR starts it from the person -> the company's packet template (merged PDFs,
    set per company in hr_packet_settings) is filled from what HR entered ->
    the person signs FIRST, HR countersigns after (Neil, Oct 22 2026: the
    company never signs before the employee) -> when it is fully signed the
    change is applied (a hire becomes an employee) -> the sealed packet is
    filed in the person's own Egnyte folder, the same folder My HR > My
    Documents already shows them.

Nexus Sign drives the record through HrSignRequest.link_kind 'life_event'
(routers/esign.py _link_hook), exactly as timesheet_review.py does for
timesheets. Rules this module keeps:

  - A hook NEVER breaks a signature: every callback runs in a SAVEPOINT and
    is swallowed on error (safe()), so a bug here rolls back only its own
    writes, never the signer's.
  - Applying is idempotent: a completion seen twice is one hire.
  - Egnyte is never called inside the signing request. The hire's folder
    cannot exist before the packet is signed, and Egnyte can be slow or down,
    so completion only queues the filing (filing_status 'pending'); the
    filing pass (process_due, run off the event loop by life_events_loop)
    creates the folder and uploads, retrying with backoff, and tells HR if it
    finally cannot.
  - Pay is salary data: stored on the event and the employee's compensation
    only, returned to hr_comp holders only, never written to a log line.
"""
import asyncio
import json
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import hire_details
import hire_documents
import hr_checklist_seed
import workflows
from countries import country_name
from currency import is_currency, money_prefix
from models import (HrCandidate, HrEntity, HrLifeEvent, HrPacketSetting, HrSignParty,
                    HrSignRequest, HrSignTemplate, HrStageEvent, NexusEmployee, NexusNotification)
import job_switch

# The offer comes first (Neil, Oct 14): "there is a document to sign, but it's
# a single document called an offer letter" - both sides sign it and the
# candidate is hired. Only then the hiring packet ("right to work
# compliance"): "if they don't accept the offer letter, you don't send them a
# hiring packet".
EVENTS = ("offer", "hire", "promotion", "separation")
CANDIDATE_KINDS = ("offer", "hire")         # events about a candidate, run from Hiring
WORKER_TYPES = ("any", "employee", "contractor")
ACTIVE = ("awaiting_sender", "sent")
# A packet built from Documents (Oct 14) exists before it is sent: waiting on
# the person's details (intake) or on HR's check (review). Busy all the same -
# nobody starts a second packet, nobody rejects the candidate under it.
OPEN = ("intake", "review") + ACTIVE
EVENT_TITLES = {"offer": "Offer Letter", "hire": "Hiring Packet", "promotion": "Promotion Letter",
                "separation": "Separation Package"}
# Every signed letter and packet goes in the person's Employment Documents -
# one of the six subfolders (egnyte_wiring.person_subfolder), never a seventh
# (Pranshu, 12/09/2026).
DEFAULT_SUBFOLDERS = {"offer": "Employment Documents", "hire": "Employment Documents",
                      "promotion": "Employment Documents", "separation": "Employment Documents"}
# Probation letters (Oct 27 2026, hr_probation.py): a confirmation or an
# extension, the employee its only signer. Not a packet setting - no EVENTS
# entry - but it rides this engine for the signature, the Documents tab copy
# and the Egnyte filing.
EVENT_TITLES["probation"] = "Probation Letter"
DEFAULT_SUBFOLDERS["probation"] = "Employment Documents"


def event_title(ev) -> str:
    """The title one event reads with: a probation letter says which one."""
    if ev.kind == "probation":
        return {"extend": "Probation Extension Letter"}.get((ev.inputs or {}).get("outcome"),
                                                             "Probation Confirmation Letter")
    return EVENT_TITLES.get(ev.kind, ev.kind)


PAY_BASES = ("hourly", "salary")
PAY_FREQUENCIES = ("weekly", "biweekly", "semimonthly", "monthly", "annual")
# Minutes to wait before each filing retry; past the end the event is marked
# failed and HR is told (a missing entity folder needs a person, not a retry).
FILING_BACKOFF_MIN = (1, 5, 15, 60, 180, 360)
LOOP_EVERY_SEC = 60
# "Last day" and "today" are calendar days where the company works, not UTC:
# at 6 PM in California it is already tomorrow in UTC, and an offboarding
# dated tomorrow must not become "immediate" at dinner time.
BUSINESS_TZ = "America/Los_Angeles"
APPLY_FAILED = "apply_failed"      # flags[].code when a signed packet could not be applied


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def safe(fn, *a, **kw) -> None:
    """Run a Nexus Sign callback in a SAVEPOINT. An error rolls back only what
    the callback wrote and is logged - the signature it rides on stands.

    It is NOT silent about it: a failure is written onto the event (flag
    `apply_failed`, the reason in apply_note) and the sender gets a priority
    notification with a Retry. A packet that was signed but never applied
    - the hire that never became an employee - is exactly the broken piece
    nobody would notice otherwise."""
    db, req = a[0], a[1]
    sp = db.begin_nested()
    try:
        fn(*a, **kw)
        sp.commit()
        return
    except Exception as e:   # logged, never raised
        sp.rollback()
        msg = f"{type(e).__name__}: {str(e)[:300]}"
        print(f"[life-events] {getattr(fn, '__name__', fn)} failed: {msg}")
    try:
        sp = db.begin_nested()
        ev = _for(db, req)
        if ev is not None:
            what = {"on_completed": "apply the signed packet", "on_progress": "record the signature",
                    "on_declined": "record the decline", "on_voided": "record the void",
                    "on_expired": "record the expiry"}.get(getattr(fn, "__name__", ""), "update the record")
            ev.flags = [f for f in (ev.flags or []) if f.get("code") != APPLY_FAILED] + [
                {"code": APPLY_FAILED, "event": getattr(fn, "__name__", "")[3:], "message": msg, "at": _now()}]
            ev.apply_note = f"Nexus could not {what}: {msg}"
            ev.updated_at = _now()
            _notify(db, ev.created_by, f"Needs Attention - {EVENT_TITLES.get(ev.kind, 'Packet')} for {ev.subject_name}",
                    f"The signatures are safe in Nexus Sign, but Nexus could not {what} ({msg}). "
                    f"Open the person and use Retry; if it keeps failing, send this message to support.",
                    ev, priority=1)
        sp.commit()
    except Exception as e2:   # pragma: no cover - the record of the failure failed too
        sp.rollback()
        print(f"[life-events] could not record the failure: {type(e2).__name__}: {e2}")


# ── small helpers ────────────────────────────────────────────────────────────

def us_long_date(iso: str) -> str:
    """'2026-10-09' -> 'October 9, 2026' - the form a letter prints (matches
    Nexus Sign's {{today}})."""
    try:
        d = datetime.strptime((iso or "")[:10], "%Y-%m-%d")
    except ValueError:
        return iso or ""
    return f"{d.strftime('%B')} {d.day}, {d.year}"


def us_date(iso: str) -> str:
    try:
        return datetime.strptime((iso or "")[:10], "%Y-%m-%d").strftime("%m/%d/%Y")
    except ValueError:
        return iso or ""


def worker_type_of(employment_type: str) -> str:
    return "contractor" if (employment_type or "") == "contractor" else "employee"


def pay_text(pay: dict) -> str:
    """'$85,000.00 per year' / '$32.50 per hour' - the {{salary}} a letter shows."""
    if not pay or pay.get("base") in (None, ""):
        return ""
    sym = money_prefix(pay.get("currency") or "USD")
    try:
        amount = f"{sym}{float(pay['base']):z,.2f}"
    except (TypeError, ValueError):
        return ""
    if pay.get("payBasis") == "hourly":
        return f"{amount} per hour"
    per = {"weekly": "per week", "biweekly": "every two weeks", "semimonthly": "twice a month",
           "monthly": "per month", "annual": "per year"}.get(pay.get("frequency") or "annual", "")
    return f"{amount} {per}".strip()


_PER_YEAR = {"weekly": 52, "biweekly": 26, "semimonthly": 24, "monthly": 12, "annual": 1}
_HOURS_A_YEAR = 2080
_PAY_AMOUNT = re.compile(r"(\d[\d,]*(?:\.\d+)?)\s*(k\b|lakhs?\b|lacs?\b|lpa\b)?", re.I)
_NOT_PAY = re.compile(r"\s*(?:%|percent|hours?\b|hrs?\b|days?\b|weeks?\b|months?\b|years?\b)", re.I)
# What an amount is per, by the words after it - the first that fits wins.
_PAY_PERIOD = ((re.compile(r"twice a month|semi-?monthly", re.I), 24),
               (re.compile(r"two weeks|bi-?weekly|other week|fortnight", re.I), 26),
               (re.compile(r"hour|/\s*hr|hourly", re.I), _HOURS_A_YEAR),
               (re.compile(r"month", re.I), 12), (re.compile(r"week", re.I), 52),
               (re.compile(r"year|annual|annum|/\s*yr", re.I), 1))


def pay_differs(text: str, pay: dict) -> bool:
    """Whether pay typed as words ("$95,000.00 per year") says another figure
    than the pay entered on the offer, whichever period either is written in:
    $3,269.23 every two weeks and "$85,000 a year" agree. Words with no figure
    in them ("as discussed"), or no pay entered, never differ. The letter is
    what the person signs, so a figure that differs is not recorded."""
    if not (text or "").strip() or not pay or pay.get("base") in (None, ""):
        return False
    try:
        base = float(pay["base"])
    except (TypeError, ValueError):
        return False
    year = base * (_HOURS_A_YEAR if pay.get("payBasis") == "hourly" else _PER_YEAR.get(pay.get("frequency") or "annual", 1))
    found = [m for m in _PAY_AMOUNT.finditer(text) if not _NOT_PAY.match(text, m.end())]
    if not found:
        return False
    for i, m in enumerate(found):
        unit = (m.group(2) or "").lower()
        amount = float(m.group(1).replace(",", "")) * (1000 if unit == "k" else 100000 if unit else 1)
        after = text[m.end():found[i + 1].start() if i + 1 < len(found) else len(text)]
        per = 1 if unit == "lpa" else next((n for rx, n in _PAY_PERIOD if rx.search(after)), 0)
        for n in ((per,) if per else (*_PER_YEAR.values(), _HOURS_A_YEAR)):
            if abs(amount * n - year) <= max(year * 0.005, 0.01):
                return False
    return True


def letter_pay_differs(ev: HrLifeEvent) -> bool:
    """The pay written in this offer or packet is not the pay entered on it."""
    return pay_differs((ev.pay_values or {}).get("salary") or "", ev.pay or {})


def pay_in_letter(tpl) -> bool:
    """Whether the template prints the pay HR types - {{salary}} in its typed
    letter, or a Salary offer field placed on one of its PDFs. Pay typed for a
    template that never shows it is stored and applied but the person never
    reads it - the preview says so (Pranshu, Oct 8)."""
    from routers.esign import attachment_merge_keys
    return (any("{{salary}}" in str(p) for p in (tpl.body or []))
            or "salary" in attachment_merge_keys(tpl.attachments or []))


def _safe_name(s: str, limit: int = 80) -> str:
    return re.sub(r'[\\/:*?"<>|]+', " ", s or "").strip()[:limit] or "Document"


def person_name(db: Session, email: str) -> str:
    email = (email or "").lower()
    e = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first() if email else None
    if e:
        return (e.display_name or f"{e.first_name} {e.last_name}").strip()
    return email.split("@")[0].replace(".", " ").title()


def clean_pay(pay: Optional[dict]) -> dict:
    """Validated pay block, or {} for none. Raises ValueError with a message
    a person can act on."""
    if not pay or pay.get("base") in (None, ""):
        return {}
    try:
        base = round(float(pay.get("base")), 2)
    except (TypeError, ValueError):
        raise ValueError("Pay must be a number.")
    if base <= 0:
        raise ValueError("Pay must be more than zero.")
    basis = pay.get("payBasis") or "salary"
    if basis not in PAY_BASES:
        raise ValueError("Pay basis must be hourly or salary.")
    freq = pay.get("frequency") or ("annual" if basis == "salary" else "")
    if basis == "salary" and freq not in PAY_FREQUENCIES:
        raise ValueError(f"Pay frequency must be one of {', '.join(PAY_FREQUENCIES)}.")
    cur = str(pay.get("currency") or "USD").strip().upper()
    if not is_currency(cur):
        raise ValueError("Pick a currency from the list.")
    return {"base": base, "payBasis": basis, "frequency": freq if basis == "salary" else "",
            "currency": cur}


def company_pay(db: Session, entity_id: str, pay: Optional[dict]) -> dict:
    """A new hire's pay in the hiring company's own currency, whatever was sent
    (Neil, 12/23/2026: rupees for the India company, dollars for the rest)."""
    return clean_pay({**pay, "currency": "INR" if country_of(db, entity_id) == "IN" else "USD"} if pay else pay)


def compensation_from_pay(pay: dict, effective: str) -> dict:
    """The employee's compensation record (Pay & Benefits shape) from an
    offer's pay. Annual is stored as monthly, the coarsest frequency the
    timecard's sync_rate_from_comp understands. Hourly is paid bi-weekly
    (Pranshu, 12/22/2026) - it used to reach People with no frequency."""
    base, freq = pay["base"], pay.get("frequency") or ("biweekly" if pay["payBasis"] == "hourly" else "")
    if pay["payBasis"] == "salary" and freq == "annual":
        base, freq = round(base / 12, 2), "monthly"
    return {"base": base, "payBasis": pay["payBasis"], "frequency": freq,
            "currency": pay.get("currency") or "USD", "effectiveDate": effective, "history": []}


# ── packet settings ──────────────────────────────────────────────────────────

def _sendable():
    """A packet row that can go out: an uploaded-PDF packet with its template,
    or a packet built from Documents (Oct 14). Never one the retired Hiring
    Setup's Use The Same put aside (archived_at, Oct 23-24 2026): it stays
    in the table, out of use, as it was when it was archived."""
    from sqlalchemy import and_, func, or_
    return and_(or_(HrPacketSetting.template_id != "", HrPacketSetting.engine == "documents"),
                func.coalesce(HrPacketSetting.archived_at, "") == "")


def is_documents(s: Optional[HrPacketSetting]) -> bool:
    return bool(s is not None and (s.engine or "pdf") == "documents")


def resolve_setting(db: Session, entity_id: str, event: str, worker_type: str,
                    role_id: str = "", country: str = "", documents_only: bool = False,
                    region: str = "") -> Optional[HrPacketSetting]:
    """The letter or packet that goes out for an event - PLACE FIRST (Neil,
    Oct 22): "there is a hiring packet that applies to California... an
    independent contractor packet that applies to India... When we open Texas
    we'll add one for Texas", and "if you've connected the India packet to the
    admin associate role, then it's an issue". A packet fits when its company
    (or every company), its country and state (or any), its kind of hire (or
    any) and, if it names roles, the role all fit. Of those the most specific
    wins: country, then state, then employee / contractor, then the company's
    own over every company's - and only last a role's own (a role adds its job
    description and confidentiality agreement to the packet; it does not pick
    a different place's paperwork). A packet for another country or state
    never matches. No country given = the company's own; no state = the
    company's, when the person works in the company's country. A row without
    a template does not count. documents_only: the packet that follows a
    signed offer starts by itself, which an uploaded-PDF packet cannot - those
    are skipped."""
    role_id = (role_id or "").strip()
    home = country_of(db, entity_id)
    country = re.sub(r"[^A-Za-z]", "", country or "").upper()[:2] or home
    region = re.sub(r"[^A-Za-z]", "", region or "").upper()[:3]
    if not region and country and country == home:
        region = region_of(db, entity_id)
    rows = (db.query(HrPacketSetting)
            .filter(HrPacketSetting.entity_id.in_([entity_id or "", ""]), HrPacketSetting.event == event,
                    _sendable()).all())
    best, best_key = None, None
    for r in rows:
        if documents_only and not is_documents(r):
            continue
        rc, rr = (r.country or "").upper(), (r.region or "").upper()
        wt, roles = (r.worker_type or "any"), (r.role_ids or [])
        if rc not in ("", country) or (rr and rr != region) or wt not in ("any", worker_type):
            continue
        if roles and role_id not in roles:
            continue
        key = (bool(rc), bool(rr), wt != "any", bool(r.entity_id), bool(roles), r.updated_at or "", r.id)
        if best_key is None or key > best_key:
            best, best_key = r, key
    return best


def country_of(db: Session, entity_id: str) -> str:
    """Where a company's people work by default - its own country (US, IN...)."""
    e = db.query(HrEntity).filter(HrEntity.id == entity_id).first() if entity_id else None
    return ((e.country if e else "") or "").strip().upper()[:2]


def place_label(worker_type: str, country: str, region: str = "") -> str:
    """'Employees in California', 'Contractors anywhere' - what a packet covers."""
    who = {"employee": "Employees", "contractor": "Contractors"}.get(worker_type or "", "Employees and contractors")
    where = place_words(country, region)
    return f"{who} in {where}" if where else f"{who} anywhere"


def region_of(db: Session, entity_id: str) -> str:
    """The state a company's people work in by default (CA, TX) - '' if unset."""
    e = db.query(HrEntity).filter(HrEntity.id == entity_id).first() if entity_id else None
    return re.sub(r"[^A-Za-z]", "", (getattr(e, "region", "") if e else "") or "").upper()[:3]


WORKER_LABELS = {"employee": "Employee", "contractor": "Contractor"}


US_STATES = {
    "AL": "Alabama", "AK": "Alaska", "AZ": "Arizona", "AR": "Arkansas", "CA": "California", "CO": "Colorado",
    "CT": "Connecticut", "DE": "Delaware", "DC": "District of Columbia", "FL": "Florida", "GA": "Georgia",
    "HI": "Hawaii", "ID": "Idaho", "IL": "Illinois", "IN": "Indiana", "IA": "Iowa", "KS": "Kansas",
    "KY": "Kentucky", "LA": "Louisiana", "ME": "Maine", "MD": "Maryland", "MA": "Massachusetts",
    "MI": "Michigan", "MN": "Minnesota", "MS": "Mississippi", "MO": "Missouri", "MT": "Montana",
    "NE": "Nebraska", "NV": "Nevada", "NH": "New Hampshire", "NJ": "New Jersey", "NM": "New Mexico",
    "NY": "New York", "NC": "North Carolina", "ND": "North Dakota", "OH": "Ohio", "OK": "Oklahoma",
    "OR": "Oregon", "PA": "Pennsylvania", "RI": "Rhode Island", "SC": "South Carolina", "SD": "South Dakota",
    "TN": "Tennessee", "TX": "Texas", "UT": "Utah", "VT": "Vermont", "VA": "Virginia", "WA": "Washington",
    "WV": "West Virginia", "WI": "Wisconsin", "WY": "Wyoming", "PR": "Puerto Rico",
}


def place_words(country: str, region: str = "") -> str:
    """'California', 'Texas', 'India' - a place the way people say it."""
    from hr_packet_docs import _country_name
    country, region = (country or "").upper(), (region or "").upper()
    if country == "US" and region:
        return US_STATES.get(region, f"{region}, United States")
    return _country_name(country)


def kind_of_hire(worker_type: str, country: str, region: str = "") -> str:
    """'a Contractor in India', 'an Employee in California' - how HR reads
    which letter a hire needs."""
    who = WORKER_LABELS.get(worker_type, "hire")
    where = place_words(country, region)
    return f"{'an' if who[0] in 'AEIOU' else 'a'} {who}" + (f" in {where}" if where else "")


def packet_choices(db: Session, entity_id: str, event: str) -> list:
    """Every packet a company could send for an event: its own and the ones
    for every company, with a template. HR may pick any of them in place
    of the one Nexus resolves (Pranshu, Oct 8)."""
    rows = (db.query(HrPacketSetting)
            .filter(HrPacketSetting.event == event, _sendable(),
                    HrPacketSetting.entity_id.in_([entity_id or "", ""])).all())
    return sorted(rows, key=lambda r: (r.entity_id == "", not (r.role_ids or []),
                                       (r.worker_type or "any") == "any"))


def packet_choice(db: Session, entity_id: str, event: str, setting_id: str) -> Optional[HrPacketSetting]:
    return next((r for r in packet_choices(db, entity_id, event) if r.id == setting_id), None)


def role_id_for_employee(db: Session, emp: NexusEmployee) -> str:
    """The job role an employee holds, by title - People records carry the
    title, not the role id."""
    role = _role_named(db, emp.company or "", emp.job_title or "")
    return role.id if role else ""


def template_roles(tpl: HrSignTemplate) -> list:
    return sorted([r for r in (tpl.roles or []) if r.get("key")], key=lambda r: r.get("order") or 1)


def setting_problems(db: Session, s: HrPacketSetting) -> list:
    """Why a packet setting would fail at send - shown on the settings screen
    and enforced at save, so HR finds out while configuring, not while a new
    hire is waiting."""
    if s.event not in EVENTS:
        return [f"Event must be one of {', '.join(EVENTS)}."]
    if s.worker_type not in WORKER_TYPES:
        return [f"Worker type must be one of {', '.join(WORKER_TYPES)}."]
    if is_documents(s):
        import hr_packet_docs as hpd
        return hpd.config_problems(db, s)
    tpl = db.query(HrSignTemplate).filter(HrSignTemplate.id == s.template_id).first() if s.template_id else None
    if not tpl:
        return ["Pick the Nexus Sign template this packet sends."]
    out = []
    if (tpl.status or "active") != "active":
        out.append(f"The template \"{tpl.name}\" is archived.")
    if tpl.entity_id and s.entity_id and tpl.entity_id != s.entity_id:
        out.append(f"The template \"{tpl.name}\" belongs to a different company.")
    roles = template_roles(tpl)
    keys = [r["key"] for r in roles]
    if s.subject_role not in keys:
        out.append(f"The template has no \"{s.subject_role}\" role for the person to sign as "
                   f"(its roles: {', '.join(keys) or 'none'}).")
    # A promotion letter is countersigned (Pranshu, Oct 23 2026): the manager -
    # or HR - signs after the person.
    if s.event == "promotion" and s.subject_role in keys and len(keys) < 2:
        out.append(f"A promotion letter is countersigned - the template \"{tpl.name}\" needs a second signer "
                   f"(the manager, or HR) besides \"{s.subject_role}\".")
    # The person signs first whatever the template's order (_parties_for,
    # Neil, Oct 22 2026) - an old company-first template is never refused.
    return out


def _tname(db: Session, tid: str) -> str:
    from models import DocTemplate
    t = db.query(DocTemplate).filter(DocTemplate.id == tid).first()
    return t.name if t else "A template that no longer exists"


def _signer_lines(db: Session, s: HrPacketSetting, flow: list) -> list:
    """ "HR - Charmi Desai (Gets A Copy)": a company's packet names who holds
    each role today (Neil, 12/16/2026: "Who is getting a copy?"). A packet
    for every company has no one person, so it keeps the role alone."""
    import hr_packet_docs as hpd
    ent = db.query(HrEntity).filter(HrEntity.id == s.entity_id).first() if s.entity_id else None
    holders = hpd.role_holders(db, ent) if ent else {}
    def who(f):
        name = (holders.get(f["role"]) or {}).get("name")
        return f"{f['roleLabel']} - {name}" if name else f["roleLabel"]
    return [f"{who(f)} ({f['actionLabel']})" for f in flow]


def ser_setting(db: Session, s: HrPacketSetting) -> dict:
    from models import NexusGroup
    role_ids = [r for r in (s.role_ids or []) if r]
    names = ({g.id: g.name for g in db.query(NexusGroup).filter(NexusGroup.id.in_(role_ids)).all()}
             if role_ids else {})
    if is_documents(s):
        # A packet built from Documents (Oct 14): templates + a signing order
        # by role. templateName/signers keep the packet list's columns working.
        import hr_packet_docs as hpd
        docs = hpd.ser_documents(db, s)
        flow = hpd.ser_flow(db, s)
        snaps = hpd.with_sources(s, hpd.load_snaps(db, list(s.doc_template_ids or []) + [
            t for t in hpd.all_block_ids(s) if t not in (s.doc_template_ids or [])])[0])
        return {"id": s.id, "engine": "documents", "entityId": s.entity_id or "", "event": s.event,
                "workerType": s.worker_type, "country": s.country or "", "region": s.region or "",
                "place": place_label(s.worker_type, s.country, s.region),
                "name": s.name or "", "templateId": "",
                "extraDocs": [{**r, "templateNames": [_tname(db, t) for t in r.get("templateIds") or []]}
                              for r in (s.extra_docs or []) if isinstance(r, dict)],
                "templateName": s.name or "Unnamed packet",
                "roleIds": role_ids, "roleNames": [names.get(r, "a role that no longer exists") for r in role_ids],
                "docTemplateIds": list(s.doc_template_ids or []), "docTemplates": docs,
                "documents": [d["name"] for d in docs], "hasLetter": False,
                "flow": flow, "signers": _signer_lines(db, s, flow),
                "verifyRole": s.verify_role or "hr", "verifyDistinct": bool(s.verify_distinct),
                "letterheadId": s.letterhead_id or "", "payMode": s.pay_mode or "",
                "emailMessage": s.email_message or "", "egnyteSubfolder": s.egnyte_subfolder or "",
                "effectiveSubfolder": (s.egnyte_subfolder or "").strip() or DEFAULT_SUBFOLDERS.get(s.event, ""),
                # The Details Form and, for a company's packet, who signs once
                # and whether they have (Oct 14).
                "detailsForm": list(s.details_form or []),
                # Who fills each variable, for this packet (Nov 3 2026).
                "fieldSources": {k: {**c, "source": hpd._source_for(s, str(c.get("source") or ""))}
                                 for k, c in (getattr(s, "field_sources", None) or {}).items() if isinstance(c, dict)},
                "intakeOrder": list(getattr(s, "intake_order", None) or []),
                # The federal forms sent after the documents (Neil, 11/02/2026).
                "federalForms": hpd.federal_forms_of(s, country_of(db, s.entity_id or "")),
                # What the documents themselves ask (Oct 14): the person's
                # questions go on their form by themselves; HR's are asked
                # when the offer is made or the packet starts.
                "templateForm": hpd.template_form(snaps), "hrQuestions": hpd.hr_questions(snaps),
                "signOnce": hpd.company_once_status(db, s, db.query(HrEntity).filter(HrEntity.id == s.entity_id).first())
                if s.entity_id else [],
                # Ready To Send (Oct 14): every check a hire needs, with its fix.
                "readiness": hpd.readiness(db, s),
                "problems": setting_problems(db, s), "updatedBy": s.updated_by or "", "updatedAt": s.updated_at or ""}
    tpl = db.query(HrSignTemplate).filter(HrSignTemplate.id == s.template_id).first() if s.template_id else None
    return {"id": s.id, "engine": "pdf", "entityId": s.entity_id or "", "event": s.event, "workerType": s.worker_type,
            "templateId": s.template_id or "", "templateName": tpl.name if tpl else "",
            "roleIds": role_ids, "roleNames": [names.get(r, "a role that no longer exists") for r in role_ids],
            "signers": [r.get("label") or r.get("key") for r in template_roles(tpl)] if tpl else [],
            "documents": [a.get("name", "document.pdf") for a in ((tpl.attachments or []) if tpl else []) if a.get("path")],
            "hasLetter": bool(tpl and tpl.body),
            "attachments": (tpl.attachments or []) if tpl else [], "roles": (tpl.roles or []) if tpl else [],
            "body": (tpl.body or []) if tpl else [],
            "subjectRole": s.subject_role or "employee", "emailMessage": s.email_message or "",
            "egnyteSubfolder": s.egnyte_subfolder or "",
            "effectiveSubfolder": (s.egnyte_subfolder or "").strip() or DEFAULT_SUBFOLDERS.get(s.event, ""),
            "problems": setting_problems(db, s), "updatedBy": s.updated_by or "",
            "updatedAt": s.updated_at or ""}


# ── serialization ────────────────────────────────────────────────────────────

def ser_event(db: Session, ev: HrLifeEvent, *, show_pay: bool) -> dict:
    req = (db.query(HrSignRequest).filter(HrSignRequest.id == ev.sign_request_id).first()
           if ev.sign_request_id else None)
    parties = []
    if req:
        for p in (db.query(HrSignParty).filter(HrSignParty.request_id == req.id)
                  .order_by(HrSignParty.ordinal).all()):
            parties.append({"id": p.id, "name": p.name, "email": p.email, "status": p.status, "role": p.role_key,
                            "order": p.ordinal, "signedAt": p.signed_at or "",
                            "isSubject": p.email == (ev.subject_email or "").lower(),
                            "partyRole": p.party_role or "signer"})
    # A promotion carries the pay BEFORE the change in inputs (old_pay) so its
    # email can say what it went up by - salary data, hr_comp holders only.
    # Pay typed as words (salary_text) is pay too.
    inputs = {k: v for k, v in (ev.inputs or {}).items() if show_pay or k not in ("old_pay", "salary_text")}
    out = {
        "id": ev.id, "kind": ev.kind, "title": event_title(ev),
        "status": ev.status, "entityId": ev.entity_id, "candidateId": ev.candidate_id,
        "employeeId": ev.employee_id, "subjectName": ev.subject_name, "subjectEmail": ev.subject_email,
        "templateId": ev.template_id, "signRequestId": ev.sign_request_id,
        "inputs": inputs, "effectiveDate": ev.effective_date or "",
        "appliedAt": ev.applied_at or "", "applyNote": ev.apply_note or "", "flags": ev.flags or [],
        "filingStatus": ev.filing_status or "", "filingPath": ev.filing_path or "",
        "filingError": ev.filing_error or "", "filingAttempts": ev.filing_attempts or 0,
        "declineReason": ev.decline_reason or "", "createdBy": ev.created_by,
        "createdAt": ev.created_at, "completedAt": ev.completed_at or "", "parties": parties,
        "hasPay": bool(ev.pay or ev.pay_values), "applyStatus": ev.apply_status or "",
        # Packets built from Documents (Oct 14).
        "engine": "documents" if (ev.documents or ev.status in ("intake", "review")) else "pdf",
        "documents": [{"documentId": d.get("documentId"), "title": d.get("title", "")} for d in (ev.documents or [])],
        "verifiedBy": ev.verified_by or "", "verifiedAt": ev.verified_at or "",
        "documentsWanted": hire_documents.ser(db, ev),
    }
    if show_pay:
        out["pay"] = ev.pay or {}
        out["payValues"] = dict(ev.pay_values or {})
    return out


# ── the hiring packet ────────────────────────────────────────────────────────

class PacketError(ValueError):
    """A send that cannot go out, with the message HR should read."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _company_role(db: Session, company: str, role_id: str):
    from models import NexusGroup
    r = db.query(NexusGroup).filter(NexusGroup.id == role_id, NexusGroup.is_job_role == 1).first()
    if not r or ((r.company_id or "") and (r.company_id or "") != (company or "")):
        return None
    return r


def _role_named(db: Session, company: str, name: str):
    """An existing role of this company (or a shared one) with that name -
    "Other" never creates a duplicate of a role that already exists."""
    from models import NexusGroup
    want = (name or "").strip().lower()
    for r in db.query(NexusGroup).filter(NexusGroup.is_job_role == 1).all():
        if (r.name or "").strip().lower() == want and (r.company_id or "") in ("", company or ""):
            return r
    return None


def role_paperwork(role) -> dict:
    """{role_description, role_docs, role_jd_file} - the duties a white-label
    Job Description prints, the role's own documents and its job description
    file (Neil, 11/03/2026), frozen into an offer's details."""
    if role is None:
        return {"role_description": "", "role_docs": [], "role_jd_file": {}, "role_jd_template": "",
                "role_offer_docs": []}
    # country / region: the place a document is kept for ('' = every hire) -
    # hr_packet_docs.role_doc_applies picks by where this person is hired.
    docs = [{"templateId": str(r.get("templateId") or ""), "replaces": str(r.get("replaces") or ""),
             "country": str(r.get("country") or ""), "region": str(r.get("region") or "")}
            for r in (getattr(role, "hiring_docs", None) or []) if isinstance(r, dict) and r.get("templateId")]
    f = getattr(role, "jd_file", None) or {}
    return {"role_description": (getattr(role, "job_description", "") or role.description or "").strip(),
            "role_docs": docs, "role_jd_file": dict(f) if isinstance(f, dict) and f.get("path") else {},
            # A job description kept in Documents (11/04/2026): its published wording, live.
            "role_jd_template": (getattr(role, "jd_template_id", "") or "") if not (isinstance(f, dict) and f.get("path")) else "",
            # What goes with the offer letter, in order (11/04/2026), frozen into the offer.
            "role_offer_docs": [dict(x) for x in (getattr(role, "offer_docs", None) or []) if isinstance(x, dict)]}


def _hire_details(db: Session, cand: HrCandidate, inputs: dict) -> dict:
    """The offer HR entered, validated, falling back to the candidate card.
    The job title is one of the hiring company's roles (Pranshu, Oct 8) - the
    role decides the title and department and, once they have a work email,
    their access. "Other" names a role the company doesn't have yet: it is
    added to the company's roles at send, with no access until an
    administrator sets it."""
    role_id = (inputs.get("role_id") or "").strip()
    new_role = (inputs.get("new_role_name") or "").strip()[:120]
    role = None
    if role_id:
        role = _company_role(db, cand.company, role_id)
        if not role:
            raise PacketError("That role is not one of this company's roles - pick another or choose Other.")
    elif new_role:
        role = _role_named(db, cand.company, new_role)      # typed a role that already exists
    elif cand.role_id:
        role = _company_role(db, cand.company, cand.role_id)
    d = {
        "role_id": role.id if role else "",
        "new_role_name": "" if role else new_role,
        "job_title": (role.name if role else (new_role or inputs.get("job_title") or cand.role_title or "")).strip(),
        "department": ((role.department if role and role.department else "")
                       or inputs.get("department") or cand.department or "").strip(),
        "start_date": (inputs.get("start_date") or cand.expected_start or "").strip()[:10],
        # The offer stands until this day (inclusive); after it the signing
        # link is dead and the packet reads Expired (Pranshu, Oct 8).
        "offer_expires": (inputs.get("offer_expires") or "").strip()[:10],
        "manager_email": (inputs.get("manager_email") or "").strip().lower(),
        # Backup Manager (Pranshu, 12/18/2026): goes on the profile at hire; never printed or emailed.
        "backup_manager_email": (inputs.get("backup_manager_email") or "").strip().lower(),
        "employment_type": (inputs.get("employment_type") or "full_time").strip(),
        "salary_text": (inputs.get("salary_text") or "").strip(),
        # The packet HR chose, when they changed it from the one Nexus picked
        # for the company and role ('' = Nexus's pick).
        "packet_id": (inputs.get("packet_id") or "").strip(),
        "merge": {k: str(v).strip() for k, v in (inputs.get("merge") or {}).items()
                  if re.fullmatch(r"[a-z0-9_]+", str(k)) and str(v).strip()},
        # What the role brings to the paperwork, as it stands when the offer is
        # made (Neil, Oct 22): its duties text and its own documents.
        **role_paperwork(role),
    }
    if role is None:
        # A role made on the offer ("Other") brings the duties HR typed there.
        d["role_description"] = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "",
                                       str(inputs.get("new_role_duties") or "")).strip()[:20000]
    from routers.hr import _EMPLOYMENT_TYPES
    if not d["job_title"]:
        raise PacketError("Pick the job title - one of the company's roles, or Other.")
    if d["new_role_name"] and not d["department"]:
        raise PacketError("Pick the department for the new role.")
    if not d["start_date"]:
        raise PacketError("Enter the start date for the offer.")
    try:
        datetime.strptime(d["start_date"], "%Y-%m-%d")
    except ValueError:
        raise PacketError("The start date is not a valid date.")
    if d["employment_type"] not in _EMPLOYMENT_TYPES:
        raise PacketError(f"Employment type must be one of {', '.join(_EMPLOYMENT_TYPES)}.")
    if not d["offer_expires"]:
        raise PacketError("Enter the date the offer expires - the signing link stops working after it.")
    try:
        datetime.strptime(d["offer_expires"], "%Y-%m-%d")
    except ValueError:
        raise PacketError("The offer expiry is not a valid date.")
    if d["offer_expires"] < _today():
        raise PacketError("The offer expiry must be today or later.")
    if expires_after_start(d["start_date"], d["offer_expires"]):
        raise PacketError("The offer must expire on or before the start date.")
    if d["manager_email"]:
        # People pickers are the curated Nexus People list - never a free email.
        if not db.query(NexusEmployee).filter(NexusEmployee.work_email == d["manager_email"]).first():
            raise PacketError("The manager must be someone in Nexus People.")
    if d["backup_manager_email"]:
        if d["backup_manager_email"] == d["manager_email"]:
            raise PacketError("The backup manager has to be someone other than the manager.")
        if not db.query(NexusEmployee).filter(NexusEmployee.work_email == d["backup_manager_email"]).first():
            raise PacketError("The backup manager must be someone in Nexus People.")
    return d


def create_company_role(db: Session, company: str, name: str, department: str, by: str, for_name: str):
    """Add a role the company didn't have yet (an offer's "Other"). It is created
    with NO access - a role's access is an administrator's decision - and
    everyone who can set it is told, so nobody is left wondering why the new
    hire can't open anything."""
    from models import NexusGroup, NexusRole
    existing = _role_named(db, company, name)
    if existing:
        return existing
    entity = db.query(HrEntity).filter(HrEntity.id == company).first() if company else None
    role = NexusGroup(id=str(uuid.uuid4()), name=name, department=department or "", is_job_role=1,
                      tier="employee", allowed_modules="", company_id=company or "",
                      description=f"Added while hiring {for_name} - set its access.",
                      created_from="hiring", created_by=by, created_at=_now())
    db.add(role)
    admins = {r.email.lower() for r in db.query(NexusRole).filter(NexusRole.role.in_(("owner", "administrator"))).all()}
    from routers.hr import _hr_notify
    for to in admins | {by.lower()}:
        _hr_notify(db, to, f"New Role Needs Access - {name}",
                   f"{by} added \"{name}\" to {entity.name if entity else 'the company'}'s roles while hiring "
                   f"{for_name}. It has no access yet - set what it can open in Settings > Access.",
                   ref_id=role.id, requested_by=by, action={"view": "admin-console", "sub": "global-access"},
                   priority=1)
    return role


def _hire_merge(db: Session, details: dict, pay: dict) -> dict:
    merge = {"job_title": details["job_title"], "department": details["department"],
             "start_date": us_long_date(details["start_date"]),
             "employment_type": details["employment_type"].replace("_", "-").title()
             .replace("Full-Time", "Full-time").replace("Part-Time", "Part-time")}
    if details["manager_email"]:
        merge["manager"] = person_name(db, details["manager_email"])
        merge["supervisor"] = merge["manager"]
    salary = details["salary_text"] or pay_text(pay)
    if salary:
        merge["salary"] = salary
    merge.update(details["merge"])
    return merge


def _parties_for(tpl: HrSignTemplate, subject_role: str, subject_name: str, subject_email: str,
                 subject_kind: str, sender: dict, manager: Optional[dict] = None) -> list:
    """One party per template role: the subject role is the person, 'manager'
    is their manager when one is given, every other role is the HR sender.
    The person signs FIRST and everyone else after, in the template's order -
    the company never signs before the person (Neil, Oct 22 2026)."""
    from routers.esign import PartyIn
    out = []
    for r in template_roles(tpl):
        key = r["key"]
        if key == subject_role:
            who = {"name": subject_name, "email": subject_email, "kind": subject_kind}
        elif key == "manager" and manager:
            who = {**manager, "kind": "internal"}
        else:
            who = {**sender, "kind": "internal"}
        out.append(PartyIn(role_key=key, name=who["name"], email=who["email"], kind=who["kind"],
                           ordinal=1 if key == subject_role else int(r.get("order") or 1) + 1,
                           party_role="signer"))
    return sorted(out, key=lambda p: p.ordinal)


def _load_candidate(db: Session, cid: str, scope, lock: bool = False) -> HrCandidate:
    q = db.query(HrCandidate).filter(HrCandidate.id == cid)
    cand = (q.with_for_update().first() if lock else q.first())
    if not cand or (scope is not None and (cand.company or "") not in scope):
        raise PacketError("Candidate not found", 404)
    return cand


def active_hire_event(db: Session, cid: str) -> Optional[HrLifeEvent]:
    """The offer letter or hiring packet still out for this candidate, if
    any. The pipeline checks it before moving the candidate away from Offer: a
    letter that is signable while the candidate is Rejected (or back in
    Interview) would hire someone HR had decided against."""
    if not cid:
        return None
    return (db.query(HrLifeEvent)
            .filter(HrLifeEvent.candidate_id == cid, HrLifeEvent.kind.in_(CANDIDATE_KINDS),
                    HrLifeEvent.status.in_(OPEN)).first())


def signed_offer(db: Session, cid: str) -> Optional[HrLifeEvent]:
    """The candidate's signed offer letter, if they have one."""
    if not cid:
        return None
    return (db.query(HrLifeEvent)
            .filter(HrLifeEvent.candidate_id == cid, HrLifeEvent.kind == "offer",
                    HrLifeEvent.status == "completed")
            .order_by(HrLifeEvent.completed_at.desc()).first())


def reroute_from_sign(db: Session, req: HrSignRequest, party: HrSignParty, new_email: str, by: str) -> bool:
    """The recipient's email was corrected in Nexus Sign, not in Hiring: the
    record follows, so the next link (the details form after a signed offer)
    never goes to the old address. For a candidate this is the same move as
    correcting the email on their card. True when it was done here, invite
    included; False = not the person the packet is about, Nexus Sign goes on.
    The caller commits."""
    new = (new_email or "").strip().lower()
    old = (party.email or "").lower()
    ev = _for(db, req)
    if ev is None or "@" not in new or new == old or old != (ev.subject_email or "").lower():
        return False
    if ev.kind not in CANDIDATE_KINDS:
        ev.subject_email, ev.updated_at = new, _now()     # Nexus Sign invites them itself
        return False
    cand = (db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).with_for_update().first()
            if ev.candidate_id else None)
    if cand is None:
        return _reroute_event(db, ev, new, by, why="email corrected in Nexus Sign")
    moved = reroute_hire_packet(db, cand, new, by, why="email corrected in Nexus Sign")
    if (cand.email or "").strip().lower() != new:
        cand.email, cand.updated_at = new, _now()
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage, to_stage=cand.stage,
                            note="Email changed in Nexus Sign.", by_email=by, created_at=_now(), kind="edit"))
    return moved


def reroute_hire_packet(db: Session, cand: HrCandidate, new_email: str, by: str,
                        why: str = "candidate email corrected in Hiring") -> bool:
    """HR corrected the candidate's email while their packet is out: the
    packet follows the correction (fresh link, old one dead, re-invited if it
    is their turn). Without this the offer keeps going to the typo. Every
    open one moves - the offer letter's envelope and a hiring packet alike
    (the email is editable through Offer, 11/14/2026)."""
    if not cand.id:
        return False
    moved = False
    for ev in (db.query(HrLifeEvent)
               .filter(HrLifeEvent.candidate_id == cand.id, HrLifeEvent.kind.in_(CANDIDATE_KINDS),
                       HrLifeEvent.status.in_(OPEN)).all()):
        moved = _reroute_event(db, ev, new_email, by, why=why) or moved
    return moved


def _reroute_event(db: Session, ev: HrLifeEvent, new_email: str, by: str,
                   why: str = "candidate email corrected in Hiring") -> bool:
    if ev.status in ("intake", "review"):
        # Not sent yet (Oct 14): the packet simply goes to the corrected address.
        ev.subject_email, ev.updated_at = new_email.strip().lower(), _now()
        _stage_note(db, ev, f"{EVENT_TITLES.get(ev.kind, 'Packet')} will go to {ev.subject_email}", by=by)
        if ev.status == "intake" and (ev.inputs or {}).get("details_saved_at"):
            # Whoever had the wrong address filled this in: the right person starts clean.
            ev.intake = {}
            ev.inputs = {k: v for k, v in ev.inputs.items() if k != "details_saved_at"}
            hire_documents.forget(db, ev)
        if ev.status == "intake" and ev.intake_token_hash:
            # The details link went to the typo - a fresh one, the old one dead.
            refresh_due(ev)
            mail_intake_after_commit(db, ev, new_intake_token(ev))
        return True
    if not ev.sign_request_id:
        return False
    from routers import esign
    req = db.query(HrSignRequest).filter(HrSignRequest.id == ev.sign_request_id).first()
    party = (db.query(HrSignParty)
             .filter(HrSignParty.request_id == ev.sign_request_id,
                     HrSignParty.email == (ev.subject_email or "").lower()).first())
    if not req or not party or req.status != "pending":
        return False
    was = ev.subject_email
    ev.subject_email = new_email.strip().lower()     # before the re-invite: the email is built for the subject
    moved = esign.reroute_party(db, req, party, email=new_email, by=by, kind="external",
                                why=why)
    if not moved:
        ev.subject_email = was
        return False
    ev.updated_at = _now()
    ev.intake_token_hash = ""         # the details link sent to the old address would hand out the new signing link
    _stage_note(db, ev, f"{EVENT_TITLES.get(ev.kind, 'Hiring packet')} now goes to {ev.subject_email}", by=by)
    return True


def hire_ctx(db: Session, cand: HrCandidate, details: dict, entity: Optional[HrEntity], sender: str) -> dict:
    """Who each role of a documents hiring packet is, for this candidate: the
    candidate signs from their personal email (external), Manager is the
    supervisor on the offer (else the role's default manager)."""
    import hr_checklists as hc
    manager = (details.get("manager_email") or "").strip().lower()
    if not manager and details.get("role_id"):
        from models import NexusGroup
        role = db.query(NexusGroup).filter(NexusGroup.id == details["role_id"]).first()
        manager = (role.default_manager_email or "").strip().lower() if role else ""
    return {"subject_email": (cand.email or "").strip().lower(), "subject_emails": [cand.email or ""],
            "subject_name": f"{cand.first_name} {cand.last_name}".strip(), "subject_kind": "external",
            "manager_email": manager, "entity": entity, "owners": hc.role_owners(db, cand.company or ""),
            "sender": (sender or "").lower(), "verifier_role": details.get("verifier_role") or ""}


def plan_hire(db: Session, user: dict, cid: str, inputs: dict, pay: Optional[dict], scope,
              lock: bool = False) -> dict:
    """Everything a hiring-packet send would do, without doing it - the
    preview HR reads before sending, and the checks the send repeats."""
    cand = _load_candidate(db, cid, scope, lock=lock)
    if cand.stage != "offer":
        raise PacketError("Move the candidate to Offer before sending the hiring packet.", 409)
    if cand.employee_id:
        raise PacketError("This candidate is already an employee.", 409)
    if not (cand.email or "").strip():
        raise PacketError("Add the candidate's personal email first - the packet goes there.")
    if not (cand.company or "").strip():
        raise PacketError("Pick the hiring company on the candidate first.")
    details = _hire_details(db, cand, inputs or {})
    try:
        clean = company_pay(db, cand.company, pay)
    except ValueError as e:
        raise PacketError(str(e))
    former = rehire_record(db, cand)
    if former is not None:
        if former.status in ("active", "onboarding", "staged"):
            raise PacketError(f"{former.first_name} {former.last_name} ({former.employee_code}) is already in People "
                              f"as {former.status} with this email - this is not a new hire. Edit their record instead.", 409)
        details["rehire_employee_id"] = former.id
    wt = worker_type_of(details["employment_type"])
    entity = db.query(HrEntity).filter(HrEntity.id == cand.company).first()
    company = entity.name if entity else "this company"
    if details["packet_id"]:
        setting = packet_choice(db, cand.company, "hire", details["packet_id"])
        if setting is None:
            raise PacketError("That packet is not one this company can send - pick another.", 409)
    else:
        setting = resolve_setting(db, cand.company, "hire", wt, details["role_id"])
    if not setting:
        raise PacketError(f"No hiring packet is set up for {company} yet - add one under "
                          f"Settings > Hiring > Hiring Documents.", 409)
    # The offer comes first (Neil, Oct 14): where an offer letter is set up
    # for this hire, the packet goes out by itself once the offer is signed.
    if resolve_setting(db, cand.company, "offer", wt, details["role_id"], country_of(db, cand.company)) is not None:
        raise PacketError("Send the offer letter first - the hiring packet goes out by itself once they sign it.", 409)
    name = f"{cand.first_name} {cand.last_name}".strip()
    if is_documents(setting):
        # Built from Documents (Oct 14): previewed here; it goes out through
        # Start Hiring Packet, review and Verify And Send.
        import hr_packet_docs as hpd
        dp = hpd.plan(db, setting, ctx=hire_ctx(db, cand, details, entity, user["email"]),
                      overrides=hpd.event_values(db, "hire", details), pay=clean, can_see_pay=bool(clean),
                      candidate_id=cand.id, entity_id=cand.company or "")
        return {"candidate": cand, "details": details, "pay": clean, "setting": setting, "template": None,
                "docplan": dp, "merge": {}, "unresolved": [], "parties": [], "subjectName": name,
                "title": f"{EVENT_TITLES['hire']} - {name}", "company": company, "former": former,
                "subfolder": (setting.egnyte_subfolder or "").strip() or DEFAULT_SUBFOLDERS["hire"]}
    problems = setting_problems(db, setting)
    if problems:
        raise PacketError(f"The {company} hiring packet needs fixing: {problems[0]}", 409)
    tpl = db.query(HrSignTemplate).filter(HrSignTemplate.id == setting.template_id).first()
    merge = _hire_merge(db, details, clean)
    from routers.esign import resolve_template
    _snapshot, unresolved = resolve_template(db, tpl, candidate_id=cand.id,
                                             entity_id=cand.company, overrides=merge)
    sender = {"name": person_name(db, user["email"]), "email": user["email"].lower()}
    parties = _parties_for(tpl, setting.subject_role or "employee", name, cand.email.strip().lower(),
                           "external", sender)
    return {"candidate": cand, "details": details, "pay": clean, "setting": setting,
            "template": tpl, "merge": merge, "unresolved": unresolved, "parties": parties,
            "title": f"{EVENT_TITLES['hire']} - {name}", "subjectName": name,
            "subfolder": (setting.egnyte_subfolder or "").strip() or DEFAULT_SUBFOLDERS["hire"],
            "company": company, "former": former}


def rehire_record(db: Session, cand: HrCandidate) -> Optional[NexusEmployee]:
    """The People record that already belongs to this email, if any - a
    former employee coming back must land on their old record, never a
    second one (Pranshu, Oct 8)."""
    email = (cand.email or "").strip().lower()
    if not email:
        return None
    from sqlalchemy import func, or_
    return (db.query(NexusEmployee)
            .filter(or_(func.lower(NexusEmployee.personal_email) == email,
                        func.lower(NexusEmployee.work_email) == email))
            .order_by(NexusEmployee.created_at.desc()).first())


def preview_out(plan: dict) -> dict:
    tpl, former = plan["template"], plan.get("former")
    rehire = ({"employeeId": former.id, "employeeCode": former.employee_code or "",
               "name": f"{former.first_name} {former.last_name}".strip(), "status": former.status or ""}
              if former is not None else None)
    if plan.get("docplan") is not None:
        dp = plan["docplan"]
        return {"engine": "documents", "title": plan["title"], "company": plan["company"],
                "packetName": plan["setting"].name or "", "documents": [d["name"] for d in dp["documents"]],
                "documentDetails": dp["documents"], "recipients": dp["recipients"], "verifier": dp["verifier"],
                "problems": dp["problems"], "printsPay": dp["printsPay"],
                "unresolved": sorted({t for d in dp["documents"] for t in d["unresolved"]}),
                "emailMessage": plan["setting"].email_message or "", "egnyteSubfolder": plan["subfolder"],
                "startDate": plan["details"]["start_date"], "expiresOn": plan["details"]["offer_expires"],
                "jobTitle": plan["details"]["job_title"], "newRole": plan["details"]["new_role_name"],
                "rehire": rehire}
    return {
        "title": plan["title"], "company": plan["company"],
        "templateId": tpl.id, "templateName": tpl.name,
        "documents": ([tpl.name] if tpl.body else []) + [a.get("name", "document.pdf") for a in (tpl.attachments or []) if a.get("path")],
        "recipients": [{"order": p.ordinal, "role": p.role_key, "name": p.name, "email": p.email,
                        "isSubject": p.kind == "external"} for p in plan["parties"]],
        "unresolved": plan["unresolved"], "emailMessage": plan["setting"].email_message or "",
        "egnyteSubfolder": plan["subfolder"], "startDate": plan["details"]["start_date"],
        "expiresOn": plan["details"]["offer_expires"],
        "salaryText": plan["merge"].get("salary", ""), "payInLetter": pay_in_letter(tpl),
        "jobTitle": plan["details"]["job_title"], "newRole": plan["details"]["new_role_name"],
        "rehire": ({"employeeId": former.id, "employeeCode": former.employee_code or "",
                    "name": f"{former.first_name} {former.last_name}".strip(), "status": former.status or ""}
                   if former is not None else None),
    }


def send_hire(db: Session, user: dict, cid: str, inputs: dict, pay: Optional[dict], scope, *,
              excluded_ack: bool, ip: str = "", user_agent: str = "") -> HrLifeEvent:
    """Send the company's hiring packet to a candidate at Offer. The
    candidate is invited at once and signs first; HR (the sender)
    countersigns after them (Neil, Oct 22 2026)."""
    plan = plan_hire(db, user, cid, inputs, pay, scope, lock=True)
    cand = plan["candidate"]
    if plan.get("docplan") is not None:
        # Never sent unverified: a packet built from Documents goes out only
        # through Start Hiring Packet -> review -> Verify And Send.
        raise PacketError("This packet is built from Documents - use Start Hiring Packet; it is sent once "
                          "HR has verified it.", 409)
    if plan["unresolved"]:
        raise PacketError("Fill in: " + ", ".join(plan["unresolved"]) + ".")
    busy = (db.query(HrLifeEvent)
            .filter(HrLifeEvent.candidate_id == cand.id, HrLifeEvent.kind == "hire",
                    HrLifeEvent.status.in_(OPEN)).first())
    if busy:
        raise PacketError("A hiring packet is already out for this candidate - void it first "
                          "to send a new one.", 409)
    now = _now()
    if plan["details"]["new_role_name"]:
        role = create_company_role(db, cand.company, plan["details"]["new_role_name"],
                                   plan["details"]["department"], user["email"], plan["subjectName"])
        plan["details"]["role_id"] = role.id
    ev = HrLifeEvent(id=str(uuid.uuid4()), kind="hire", status="awaiting_sender",
                     entity_id=cand.company, candidate_id=cand.id, subject_name=plan["subjectName"],
                     subject_email=cand.email.strip().lower(), setting_id=plan["setting"].id,
                     template_id=plan["template"].id,
                     inputs=dict(plan["details"]),
                     pay=plan["pay"], effective_date=plan["details"]["start_date"],
                     created_by=user["email"].lower(), created_at=now, updated_at=now)
    db.add(ev)
    first = plan["parties"][0] if plan["parties"] else None
    sender_first = bool(first and first.kind == "internal" and first.email == user["email"].lower())
    from fastapi import HTTPException
    from routers.esign import envelope_from_template
    try:
        out = envelope_from_template(
            db, user, plan["template"], parties=plan["parties"], title=plan["title"],
            candidate_id=cand.id, entity_id=cand.company, merge=plan["merge"],
            message=plan["setting"].email_message or "", expires_on=plan["details"]["offer_expires"],
            ip=ip, user_agent=user_agent,
            excluded_ack=excluded_ack, link_kind="life_event", link_id=ev.id,
            sender_signs_first=sender_first,
            prints_pay=pay_in_letter(plan["template"]) or bool(plan["pay"])
            or bool(plan["details"].get("salary_text")))
    except HTTPException as e:
        raise PacketError(str(e.detail), e.status_code)
    ev.sign_request_id = out["id"]
    if not sender_first:
        ev.status = "sent"
    db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage,
                        to_stage=cand.stage, by_email=user["email"], created_at=now,
                        note=f"Hiring packet sent to {ev.subject_email} - offer expires {us_date(plan['details']['offer_expires'])}"
                        + (f" - rehire of {plan['former'].employee_code}" if plan.get("former") is not None else "")))
    db.commit()
    return ev


# ── packets built from Documents: start, edit, void (Oct 14) ─────────────────
# Start -> the documents are generated at once -> the verifier reviews them ->
# Verify And Send (hr_packet_docs.verify_and_send). Nothing reaches Nexus Sign
# before the verifier has checked it.

INTAKE_FIELDS = ("first_name", "last_name", "preferred_name", "dob", "gender", "phone", "address", *hire_details.ADDRESS_PARTS,
                 "permanent_address", "emergency_name", "emergency_relationship", "emergency_phone")
# Everything but a preferred name and the address' second line (Neil, 12/23/2026).
INTAKE_OPTIONAL = ("preferred_name", "street2")
_INTAKE_MAX = {"address": 300, "permanent_address": 300, "street": 200}


def clean_intake(values: Optional[dict]) -> dict:
    """The person's details: known fields only, trimmed and capped, no control
    characters. Never a national ID number."""
    out = {}
    for k in INTAKE_FIELDS:
        v = re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", "", str((values or {}).get(k) or "")).strip()
        if k in ("first_name", "last_name", "preferred_name"):
            v = re.sub(r"\s*[\\/]\s*", " ", v).strip()      # a name becomes a folder's name
        elif k == "dob":
            v = _iso_day(v)
            v = v if "1900-01-01" <= v < _today() else ""
        elif k == "gender":
            v = next((g for g in _GENDERS if g.lower() == v.lower()), "")
        if v:
            out[k] = v[:_INTAKE_MAX.get(k, 120)]
    line = hire_details.one_line(out)
    if out.get("street") and not out.get("address"):
        out["address"] = line                               # what every document and the profile print
    elif out.get("address") and out["address"] != line:     # HR retyped the line: the old parts are not its parts
        out = {k: v for k, v in out.items() if k not in hire_details.ADDRESS_PARTS}
    return out


def four_options(inputs: dict) -> dict:
    """The Four Options (Neil, Oct 14: "the only thing that changes ... role,
    job description ... timings, pay") beyond the role and pay HR already
    picks: the work timings and the job description template."""
    days = [str(d).lower()[:3] for d in (inputs.get("work_days") or [])
            if str(d).lower()[:3] in ("mon", "tue", "wed", "thu", "fri", "sat", "sun")]
    return {"work_start": str(inputs.get("work_start") or "").strip()[:5],
            "work_end": str(inputs.get("work_end") or "").strip()[:5],
            "work_days": list(dict.fromkeys(days)),
            "timings_text": str(inputs.get("timings_text") or "").strip()[:200],
            "jd_template_id": str(inputs.get("jd_template_id") or "").strip()}


def _check_jd(db: Session, jd_id: str) -> None:
    if not jd_id:
        return
    from models import DocTemplate
    t = db.query(DocTemplate).filter(DocTemplate.id == jd_id).first()
    if not t or t.status != "active":
        raise PacketError("The job description template is archived or gone - pick another from Documents > Templates.")


def clean_pay_values(db: Session, setting: HrPacketSetting, values: Optional[dict], jd_id: str = "",
                     inputs: Optional[dict] = None) -> dict:
    """Pay typed per pay variable of THIS packet - "$22.00 per hour plus
    commission". Only pay variables, at most 200 characters each."""
    import hr_packet_docs as hpd
    ids = hpd.template_ids_for(setting, {**(inputs or {}), "jd_template_id": jd_id}, "hire")
    snaps, _ = hpd.load_snaps(db, ids)
    allowed = hpd.pay_tokens(snaps) | {"salary"}
    out = {}
    for k, v in (values or {}).items():
        k = str(k).strip()
        v = re.sub(r"[\x00-\x1f\x7f]", "", str(v or "")).strip()[:200]
        if not v:
            continue
        if k not in allowed:
            raise PacketError(f'"{k}" is not a pay detail of this packet.')
        out[k] = v
    return out


def reserve_code(db: Session) -> str:
    """The employee number a hire's documents can print before the hire
    exists: the next free one, counting numbers already promised to hires
    still in progress, so two packets never print the same number."""
    from routers.hr import _next_code
    best = _next_code(db)
    taken = {(e.inputs or {}).get("employee_code") for e in db.query(HrLifeEvent)
             .filter(HrLifeEvent.kind.in_(CANDIDATE_KINDS), HrLifeEvent.status.in_(OPEN)).all()}
    m = re.fullmatch(r"GG-(\d+)", best)
    n = int(m.group(1)) if m else 1
    while f"GG-{n:03d}" in taken:
        n += 1
    return f"GG-{n:03d}"


def start_hire(db: Session, user: dict, cid: str, inputs: dict, pay: Optional[dict], pay_values: Optional[dict],
               details: Optional[dict], scope, intake_mode: str = "hr") -> tuple:
    """Start Hiring Packet. HR fills the details: the documents are generated
    at once and the verifier is asked to check them. The candidate fills them:
    they get a link, and the documents are generated when they submit.
    Returns (event, intake token or ''). Commits."""
    import hr_packet_docs as hpd
    plan = plan_hire(db, user, cid, inputs, pay, scope, lock=True)
    cand, setting, d = plan["candidate"], plan["setting"], plan["details"]
    if plan.get("docplan") is None:
        raise PacketError("This company's hiring packet is an uploaded PDF - use Send Hiring Packet.", 409)
    if active_hire_event(db, cand.id):
        raise PacketError("A hiring packet is already open for this candidate - void it first.", 409)
    opts = four_options(inputs or {})
    _check_jd(db, opts["jd_template_id"])
    person = clean_intake(details)
    by_candidate = intake_mode == "candidate"
    if not by_candidate and (not person.get("first_name") or not person.get("last_name")):
        raise PacketError("Enter their legal first and last name.")
    if not by_candidate:
        # The packet's own Details Form, filled by HR. What is still empty
        # shows on the review and blocks sending if the form requires it.
        try:
            answers = hpd.clean_answers(hpd.form_view(db, setting, hpd.template_ids_for(setting, {**d, **opts}, "hire")),
                                        (details or {}).get("answers"))
        except hpd.PacketProblem as e:
            raise PacketError(str(e))
        if answers:
            person["answers"] = answers
    now = _now()
    if d["new_role_name"]:
        role = create_company_role(db, cand.company, d["new_role_name"], d["department"], user["email"],
                                   plan["subjectName"])
        d["role_id"] = role.id
    extra = d.pop("merge", {}) or {}
    stored = {**d, **opts, "extra": extra, "verifier_role": setting.verify_role or "hr", "engine": "documents"}
    snaps, _ = hpd.load_snaps(db, hpd.template_ids_for(setting, {**d, **opts}, "hire"))
    if any("employee_code" in s.tokens for s in snaps):
        stored["employee_code"] = (plan["former"].employee_code if plan.get("former") is not None
                                   else reserve_code(db)) or ""
    name = (f"{person.get('first_name', '')} {person.get('last_name', '')}".strip()
            or f"{cand.first_name} {cand.last_name}".strip())
    ev = HrLifeEvent(id=str(uuid.uuid4()), kind="hire", status="intake" if by_candidate else "review",
                     entity_id=cand.company, candidate_id=cand.id, subject_name=name,
                     subject_email=cand.email.strip().lower(), setting_id=setting.id, template_id="",
                     inputs=stored, pay=plan["pay"],
                     pay_values=clean_pay_values(db, setting, pay_values, opts["jd_template_id"], d),
                     intake=person, effective_date=d["start_date"], documents=[],
                     created_by=user["email"].lower(), created_at=now, updated_at=now)
    db.add(ev)
    if by_candidate:
        token = new_intake_token(ev)
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage, to_stage=cand.stage,
                            by_email=user["email"], created_at=now,
                            note=f"Hiring packet started - {cand.first_name} was asked for their details"))
        db.commit()
        return ev, token
    card_from_intake(db, ev)
    db.flush()
    p = hpd.event_plan(db, ev, setting, sender=user["email"], can_see_pay=True)
    hpd.sync_documents(db, ev, setting, p, user["email"].lower())
    db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage, to_stage=cand.stage,
                        by_email=user["email"], created_at=now,
                        note=f"Hiring packet started - waiting for {p['verifier']['name'] or 'HR'} to verify"))
    _ask_verifier(db, ev, p)
    db.commit()
    return ev, ""


# ── the offer letter (Neil, Oct 14) ─────────────────────────────────────────
# Move To Offer -> HR answers the questions (who they are hired as and where,
# the role, start, pay, and whatever the letter itself asks of HR) -> Nexus
# picks the ONE offer letter for that kind of hire and fills it ("the
# document will make itself") -> the verifier checks it -> Nexus Sign: the
# company, then the candidate - from their email, no Nexus login -> signed
# by both = hired, and the hiring packet starts by itself.

OFFER_STAGES = ("applied", "screening", "interview", "decision", "offer")
# What an offer letter can print from the offer form beyond the role, start
# and pay - the form asks for one only when the letter prints it.
OFFER_PRINTS = ("address", "permanent_address", "preferred_name", "phone", "work_location", "work_schedule",
                "work_hours", "work_days", "manager", "supervisor", "offer_expires", "employee_code")


def offer_details(db: Session, cand: HrCandidate, inputs: dict) -> dict:
    """The offer HR entered, validated. Employee or contractor is HR's answer,
    never a guess (Neil: "we could have an accounting associate who is an
    employee. We could have an accounting associate who is a contractor")."""
    wt = str(inputs.get("worker_type") or "").strip().lower()
    if wt not in WORKER_LABELS:
        raise PacketError("Choose whether they are hired as an Employee or a Contractor - it decides which "
                          "offer letter goes.")
    et = str(inputs.get("employment_type") or "").strip()
    if wt == "contractor":
        et = "contractor"
    elif et in ("", "contractor"):
        et = "full_time"
    d = _hire_details(db, cand, {**inputs, "employment_type": et})
    if not d["backup_manager_email"]:       # mandatory on an offer (Neil, 12/22/2026)
        raise PacketError("Pick the backup manager - who covers when the manager is out.")
    country = re.sub(r"[^A-Za-z]", "", str(inputs.get("country") or "")).upper()[:2] or country_of(db, cand.company)
    # The state they work in (Neil, Oct 22: California and Texas get different
    # paperwork) - HR's answer, else the company's when it is the same country.
    region = re.sub(r"[^A-Za-z]", "", str(inputs.get("region") or "")).upper()[:3]
    if not region and country == country_of(db, cand.company):
        region = region_of(db, cand.company)
    d.update({"worker_type": wt, "country": country, "region": region,
              "work_location": re.sub(r"[\x00-\x1f\x7f]", "", str(inputs.get("work_location") or "")).strip()[:500],
              **_work_place(db, cand.company, inputs)})
    d.update(work_zones(db, cand.company, country, region, inputs.get("hours_in")))
    # One-off documents for this hire alone (Neil, 12/18/2026: "do you want to
    # add anything else?"): kept on the offer, added on its review, and sent
    # with the hiring packet (hr_packet_docs.template_ids_for). The role
    # itself is never touched.
    d["extra_docs"] = extra_docs(db, inputs.get("extra_docs"))
    # Documents We Need From Them (12/22/2026): this offer's own copy of the
    # list. start_packet_after_offer carries it to the hiring packet.
    try:
        d["wanted_docs"] = hire_documents.clean_rows(inputs.get("wanted_docs"))
    except hire_documents.DocumentsProblem as e:
        raise PacketError(str(e), e.status)
    # Offer Comes From (Neil, 12/18/2026: "who is hiring, or be able to
    # select"): a named person - whoever is sending it, the supervisor, anyone
    # in Nexus People - or, as before, the head of HR / the department head.
    if inputs.get("offer_from") == "person":
        from hiring_screening import _person
        email = str(inputs.get("offer_from_email") or "").strip().lower()
        if not _person(db, email):
            raise PacketError("Pick who the offer comes from - someone in Nexus People.")
        d.update({"offer_from": "person", "offer_from_email": email})
        return d
    frm = "department_head" if inputs.get("offer_from") == "department_head" else "hr"
    email = offer_from_people(db, cand.company, d["department"])[frm]
    if frm == "department_head" and not email:
        dept = f"The {d['department']} department" if d["department"] else "This role's department"
        raise PacketError(f"{dept} has no head set up - choose Head of HR, or set the head under "
                          f"Settings > Companies > Departments.")
    d.update({"offer_from": frm, "offer_from_email": email})
    return d


def _work_place(db: Session, company: str, inputs: dict) -> dict:
    """Where they work, as People > Time & Scheduling keeps it: On-Site, Remote
    or Hybrid and the locations ticked on the offer. They become the person's
    own at the hire (Pranshu, 12/24/2026)."""
    from routers.hr import _WORK_MODES, _work_locations
    mode = str(inputs.get("work_mode") or "")
    if mode not in _WORK_MODES:
        return {}
    known = {x["id"] for x in _work_locations(db, company)}
    ids = [str(i) for i in (inputs.get("work_site_ids") or []) if str(i) in known]
    return {"work_mode": mode, "work_site_ids": [] if mode == "remote" else list(dict.fromkeys(ids))}


def work_zones(db: Session, company: str, country: str, region: str, hours_in) -> dict:
    """{work_zone, local_zone}: the zone the offer's hours were typed in - the
    company's unless HR said they are the person's own - and the zone of the
    place they work in (Works In), so the letter prints their local hours."""
    import hr_analytics
    from routers.directory import _COUNTRY_TZ, _US_STATE_TZ
    company_zone = hr_analytics.company_tz(db, company or "")
    own = (_US_STATE_TZ.get(region) if country == "US" else None) or _COUNTRY_TZ.get(country) or company_zone
    return {"work_zone": own if hours_in == "local" else company_zone, "local_zone": own}


def extra_docs(db: Session, ids, event_id: str = "") -> list:
    """The one-off documents picked on an offer: active templates, and the
    PDFs uploaded for this very event."""
    from hr_packet_docs import ONE_OFF
    from models import DocTemplate
    out = []
    for t in list(dict.fromkeys(str(x) for x in (ids or []) if x))[:MAX_ADDED_DOCS]:
        row = db.query(DocTemplate).filter(DocTemplate.id == t).first()
        mine = row is not None and row.status == ONE_OFF and event_id and event_id in (row.tags or [])
        if row is None or not (row.status == "active" or mine):
            raise PacketError("A document you added is archived or gone - take it off and pick another.")
        out.append(t)
    return out


def offer_from_people(db: Session, company: str, department: str) -> dict:
    """Who an offer comes from (Neil, Oct 22): {"hr": the head of HR - the
    company's HR department head, else its HR contact; "department_head": the
    head of the role's department}. '' = nobody set up (or no longer here)."""
    from models import HrDepartment
    from hiring_screening import _person
    want = (department or "").strip().lower()
    hr = head = ""
    for row in db.query(HrDepartment).filter(HrDepartment.company_id == (company or "")).all():
        name, lead = (row.name or "").strip().lower(), (row.lead_email or "").strip().lower()
        if not _person(db, lead):
            continue
        if name in ("hr", "human resources") and not hr:
            hr = lead
        if want and name == want:
            head = lead
    if not hr:
        from hiring_screening import hr_contacts_here
        hr = next(iter(hr_contacts_here(db, company)), "")
    return {"hr": hr, "department_head": head}


def _describe(db: Session, s: Optional[HrPacketSetting], department: str = "", role_id: str = "",
              kind: str = "offer", role_docs=None, offer_docs=None, country: str = "", region: str = "",
              forms=None) -> Optional[dict]:
    """What a letter or packet needs from HR, for the offer form - with the
    documents it adds for this person's team and role (a hiring packet with
    the role's own documents filled in)."""
    if s is None:
        return None
    import hr_packet_docs as hpd
    ids = hpd.template_ids_for(s, {"department": department, "role_id": role_id, "role_docs": role_docs or [],
                                   "country": country, "region": region,
                                   "jd_in_offer": True, "role_offer_docs": offer_docs or []}, kind)
    snaps, problems = hpd.load_snaps(db, ids)
    snaps = hpd.with_sources(s, snaps)
    tokens = {t for snap in snaps for t in snap.tokens}
    # A hiring packet's federal forms, listed after its documents (12/24/2026).
    from federal_forms import FORMS
    forms = [FORMS[k]["title"] for k in forms or []]
    return {"id": s.id, "name": s.name or "", "workerType": s.worker_type or "any", "country": s.country or "",
            "documents": [snap.name for snap in snaps] + forms, "templateIds": [snap.tpl.id for snap in snaps], "problems": problems,
            "hrQuestions": hpd.hr_questions(snaps), "prints": sorted(tokens & set(OFFER_PRINTS)),
            "personQuestions": [f["label"] for f in hpd.template_form(snaps)],
            "printsPay": hpd.packet_prints_pay(s, snaps)}


def offer_options(db: Session, cand: HrCandidate, worker_type: str, country: str, role_id: str,
                  chosen: str = "", new_role: bool = False, department: str = "", region: str = "") -> dict:
    """The Move To Offer form: which offer letter this kind of hire gets, the
    hiring packet that follows it, and everything either asks of HR - so HR
    answers once, at the offer (Neil: "the time to do it is right at sending
    an offer")."""
    wt = (worker_type or "").strip().lower()
    company_country = country_of(db, cand.company)
    country = re.sub(r"[^A-Za-z]", "", country or "").upper()[:2] or company_country
    company_region = region_of(db, cand.company)
    region = re.sub(r"[^A-Za-z]", "", region or "").upper()[:3] or (company_region if country == company_country else "")
    # A new role ("Other") has no role of its own yet - never the card's.
    role_id = "" if new_role else (role_id or cand.role_id or "").strip()
    entity = db.query(HrEntity).filter(HrEntity.id == cand.company).first()
    company = entity.name if entity else "this company"
    choices = [{"id": r.id, "name": r.name or "Unnamed", "workerType": r.worker_type or "any", "country": r.country or "",
                "region": r.region or ""}
               for r in packet_choices(db, cand.company, "offer")]
    out = {"country": country, "companyCountry": company_country, "region": region, "companyRegion": company_region,
           "choices": choices, "offerLetter": None, "hiringPacket": None, "missing": "", "missingPacket": ""}
    if wt not in WORKER_LABELS:
        return out
    letter = packet_choice(db, cand.company, "offer", chosen) if chosen else None
    letter = letter or resolve_setting(db, cand.company, "offer", wt, role_id, country, region=region)
    packet = resolve_setting(db, cand.company, "hire", wt, role_id, country, documents_only=True, region=region)
    from models import NexusGroup
    role = db.query(NexusGroup).filter(NexusGroup.id == role_id).first() if role_id else None
    department = (role.department if role is not None else "") or department or cand.department or ""
    out["offerLetter"] = _describe(db, letter, department, role_id,
                                   offer_docs=role_paperwork(role)["role_offer_docs"])
    import hr_packet_docs as hpd
    out["hiringPacket"] = _describe(db, packet, department, role_id, kind="hire",
                                    forms=hpd.federal_kinds(packet, company_country, wt, country),
                                    role_docs=role_paperwork(role)["role_docs"], country=country, region=region)
    from hr_packet_docs import name_of
    out["offerFrom"] = {k: {"email": e, "name": name_of(db, e) if e else ""}
                        for k, e in offer_from_people(db, cand.company, department).items()}
    out["offerFrom"]["department"] = department
    out["documentsWanted"] = hire_documents.for_country(db, country)
    # The hours' time zones, named as the letter will print them.
    from datetime import datetime
    from zoneinfo import ZoneInfo
    z = work_zones(db, cand.company, country, region, "")
    out["zones"] = {k: {"zone": z[key], "name": datetime.now(ZoneInfo(z[key])).strftime("%Z")}
                    for k, key in (("company", "work_zone"), ("local", "local_zone"))}
    if letter is None:
        out["missing"] = (f"No offer letter is set up for {kind_of_hire(wt, country, region)} at {company} yet - add one "
                          f"under Settings > Hiring > Hiring Documents > Offer Letter.")
    if packet is None:
        out["missingPacket"] = _no_packet_text(wt, country, region, company)
    return out


def _no_packet_text(wt: str, country: str, region: str, company: str) -> str:
    return (f"No hiring packet is set up for {kind_of_hire(wt, country, region)} at {company} - set one up in "
            f"Settings > Hiring > Hiring Documents > Hiring Packet before sending the offer, so the new hire is "
            f"never left waiting after they sign it.")


def plan_offer(db: Session, user: dict, cid: str, inputs: dict, pay: Optional[dict], scope,
               lock: bool = False) -> dict:
    """Everything an offer would do, without doing it."""
    import hr_packet_docs as hpd
    cand = _load_candidate(db, cid, scope, lock=lock)
    if cand.stage not in OFFER_STAGES:
        raise PacketError(f"{cand.first_name} is {cand.stage.title()} - only a candidate still in the pipeline "
                          f"gets an offer.", 409)
    if cand.employee_id:
        raise PacketError("This candidate is already an employee.", 409)
    if not (cand.email or "").strip():
        raise PacketError("Add the candidate's personal email first - the offer goes there.")
    if not (cand.company or "").strip():
        raise PacketError("Pick the hiring company on the candidate first.")
    d = offer_details(db, cand, inputs or {})
    try:
        clean = company_pay(db, cand.company, pay)
    except ValueError as e:
        raise PacketError(str(e))
    former = rehire_record(db, cand)
    if former is not None:
        if former.status in ("active", "onboarding", "staged"):
            raise PacketError(f"{former.first_name} {former.last_name} ({former.employee_code}) is already in People "
                              f"as {former.status} with this email - this is not a new hire. Edit their record instead.", 409)
        d["rehire_employee_id"] = former.id
    entity = db.query(HrEntity).filter(HrEntity.id == cand.company).first()
    company = entity.name if entity else "this company"
    if d["packet_id"]:
        setting = packet_choice(db, cand.company, "offer", d["packet_id"])
        if setting is None:
            raise PacketError("That offer letter is not one this company can send - pick another.", 409)
    else:
        setting = resolve_setting(db, cand.company, "offer", d["worker_type"], d["role_id"], d["country"],
                                  region=d.get("region", ""))
    if setting is None:
        raise PacketError(f"No offer letter is set up for {kind_of_hire(d['worker_type'], d['country'], d.get('region', ''))} at {company} "
                          f"yet - add one under Settings > Hiring > Hiring Documents > Offer Letter.", 409)
    if not is_documents(setting):
        raise PacketError("Offer letters are built from Documents - set this one up again there.", 409)
    packet = resolve_setting(db, cand.company, "hire", d["worker_type"], d["role_id"], d["country"], documents_only=True,
                             region=d.get("region", ""))
    # Never an offer with nothing to follow it (Neil, Oct 22): a hire who signs
    # and then waits on paperwork nobody set up is the failure to prevent.
    if packet is None:
        raise PacketError(_no_packet_text(d["worker_type"], d["country"], d.get("region", ""), company), 409)
    dp = hpd.plan(db, setting, ctx=hire_ctx(db, cand, d, entity, user["email"]),
                  overrides=hpd.event_values(db, "offer", d), pay=clean, can_see_pay=bool(clean),
                  candidate_id=cand.id, entity_id=cand.company or "")
    return {"candidate": cand, "details": d, "pay": clean, "setting": setting, "packet": packet, "docplan": dp,
            "former": former, "company": company, "subjectName": f"{cand.first_name} {cand.last_name}".strip()}


def offer_pay_snaps(db: Session, setting: HrPacketSetting, inputs: dict) -> list:
    """The documents an offer's pay can be printed in: the letter, and the
    hiring packet that follows it (HR answers both at the offer)."""
    import hr_packet_docs as hpd
    ids = hpd.template_ids_for(setting, inputs, "offer")
    packet = (db.query(HrPacketSetting).filter(HrPacketSetting.id == inputs.get("hire_packet_id")).first()
              if inputs.get("hire_packet_id") else None)
    if packet is not None:
        ids += [t for t in hpd.template_ids_for(packet, inputs, "hire") if t not in ids]
    return hpd.load_snaps(db, ids)[0]


def _no_pay_in(snaps: list, extra: dict) -> None:
    """HR's plain answers never carry pay - a pay question is entered as pay
    (Pay & Benefits only, never on a document row)."""
    import hr_packet_docs as hpd
    defs = {}
    for snap in snaps:
        defs.update(snap.defs)
    for k in extra or {}:
        if hpd.is_pay_token(k, defs):
            raise PacketError(f'"{k.replace("_", " ")}" is pay - enter it with the pay (Pay & Benefits access needed).')


def _pay_for(snaps: list, values: Optional[dict]) -> dict:
    """Pay typed per pay variable - only the pay variables these documents
    print (and {{salary}}), at most 200 characters each."""
    import hr_packet_docs as hpd
    allowed = hpd.pay_tokens(snaps) | {"salary"}
    out = {}
    for k, v in (values or {}).items():
        k = str(k).strip()
        v = re.sub(r"[\x00-\x1f\x7f]", "", str(v or "")).strip()[:200]
        if not v:
            continue
        if k not in allowed:
            raise PacketError(f'"{k}" is not a pay detail of this offer or its hiring packet.')
        out[k] = v
    return out


def start_offer(db: Session, user: dict, cid: str, inputs: dict, pay: Optional[dict], pay_values: Optional[dict],
                details: Optional[dict], scope) -> HrLifeEvent:
    """Move To Offer: the letter is generated at once from HR's answers and
    the verifier is asked to check it. The candidate is at Offer from here.
    HR's answers for the hiring packet that follows are kept with it, so
    nobody is asked twice. Commits."""
    ev, p = _build_offer(db, user, cid, inputs, pay, pay_values, details, scope, preview=False)
    # Whoever made the offer checks and sends it themselves, pay and all (Neil,
    # 12/09/2026) - the verifier is asked only when the packet wants a second person.
    import hr_packet_docs as hpd
    setting = hpd.event_setting(db, ev)
    by_maker = setting is not None and hpd.may_send(ev, setting, p["verifier"]["email"], user["email"])
    if by_maker:
        _stage_note(db, ev, "Offer letter created - to check and send", by=user["email"])
    else:
        _stage_note(db, ev, f"Offer letter created - waiting for {p['verifier']['name'] or 'HR'} to check and send it",
                    by=user["email"])
        _ask_verifier(db, ev, p)
    db.commit()
    return ev


def preview_offer(db: Session, user: dict, cid: str, inputs: dict, pay: Optional[dict], pay_values: Optional[dict],
                  details: Optional[dict], scope, *, can_see_pay: bool) -> tuple:
    """Preview before Create (Neil, 11/04/2026: "preview should happen prior to
    create ... to make sure that no mistakes have been made"): the offer letter
    with its job description, exactly as Create Offer
    Letter would make them - built inside this request and rolled back, so
    nothing is kept and nobody is told. Returns (pdf, unfilled names)."""
    try:
        ev, _p = _build_offer(db, user, cid, inputs, pay, pay_values, details, scope, preview=True)
        return _render_draft(db, ev, can_see_pay=can_see_pay)
    finally:
        db.rollback()


def _render_draft(db: Session, ev: HrLifeEvent, *, can_see_pay: bool) -> tuple:
    """(pdf, unfilled names) of an event built but not committed."""
    import io
    import hr_packet_docs as hpd
    from pypdf import PdfReader, PdfWriter
    from models import Document
    db.flush()                       # autoflush is off: the new document rows are read below
    setting = hpd.event_setting(db, ev)
    pay_now = hpd.event_pay(db, ev, setting) if can_see_pay else {}
    rendered, unfilled = [], []
    for e in ev.documents or []:
        row = db.query(Document).filter(Document.id == e["documentId"]).first()
        pdf, missing = hpd.render_row(db, row, pay_now, setting=setting)
        unfilled += [m for m in missing if m not in unfilled]
        rendered.append((row, e, pdf, []))
    if rendered and (ev.inputs or {}).get("jd_in_offer"):
        rendered = hpd.offer_with_jd(ev, rendered)
    elif rendered and ev.kind == "promotion":        # as build_envelope sends it
        rendered = hpd.promotion_with_jd(ev, rendered)
    out = PdfWriter()
    for _row, _e, pdf, _f in rendered:
        for page in PdfReader(io.BytesIO(pdf)).pages:
            out.add_page(page)
    buf = io.BytesIO()
    out.write(buf)
    return buf.getvalue(), unfilled


def _build_offer(db: Session, user: dict, cid: str, inputs: dict, pay: Optional[dict], pay_values: Optional[dict],
                 details: Optional[dict], scope, *, preview: bool) -> tuple:
    """The offer event and its documents, flushed, not committed - shared by
    Create and Preview so the preview is the letter that will be made. A
    preview creates no role and moves no stage; the caller rolls it back."""
    import hr_packet_docs as hpd
    plan = plan_offer(db, user, cid, inputs, pay, scope, lock=True)
    cand, setting, d, packet = plan["candidate"], plan["setting"], plan["details"], plan["packet"]
    if active_hire_event(db, cand.id):
        raise PacketError("An offer letter or hiring packet is already open for this candidate - void it first.", 409)
    opts = four_options(inputs or {})
    # A role that took the job description off its offer sends none (12/06/2026).
    if not hpd.offer_has_jd(d):
        opts["jd_template_id"] = ""
    # The role's job description kept in Documents wins over a pick (11/04/2026).
    elif d.get("role_jd_template") and not d.get("role_jd_file"):
        opts["jd_template_id"] = d["role_jd_template"]
        try:
            _check_jd(db, opts["jd_template_id"])
        except PacketError:
            raise PacketError(f'{d["job_title"] or "This role"}\'s job description in Documents is archived or gone - '
                              f"pick another under Settings > People & Access > Roles > Job Description / Documents.") from None
    _check_jd(db, opts["jd_template_id"])
    # The job description goes out WITH the offer, after the letter (Neil,
    # 11/03/2026) - so never without one.
    if hpd.offer_has_jd(d) and not d.get("role_jd_file") and not d.get("role_jd_template"):
        if not opts["jd_template_id"]:
            raise PacketError("Pick the Job Description document - it is printed after the offer letter.")
        if not d.get("role_description"):
            raise PacketError(f'{d["job_title"] or "This role"} has no job description yet - type its duties or upload '
                              f"a file under Settings > People & Access > Roles, then make the offer.")
    person = clean_intake({"first_name": cand.first_name, "last_name": cand.last_name, "phone": cand.phone,
                           **{k: v for k, v in (details or {}).items() if str(v or "").strip()}})
    if not person.get("first_name") or not person.get("last_name"):
        raise PacketError("Enter their legal first and last name.")
    now = _now()
    if d["new_role_name"] and not preview:
        role = create_company_role(db, cand.company, d["new_role_name"], d["department"], user["email"],
                                   plan["subjectName"])
        d["role_id"] = role.id
        if not (role.job_description or "").strip():
            role.job_description = d["role_description"]
    extra = d.pop("merge", {}) or {}
    stored = {**d, **opts, "extra": extra, "verifier_role": setting.verify_role or "hr", "engine": "documents",
              "hire_packet_id": packet.id if packet is not None else "",
              # The job description rides with this offer, not the packet after it.
              "jd_in_offer": True}
    _no_pay_in(offer_pay_snaps(db, setting, stored), extra)
    letter_snaps, _ = hpd.load_snaps(db, hpd.template_ids_for(setting, d, "offer"))
    packet_ids = hpd.template_ids_for(packet, {**d, **opts}, "hire") if packet is not None else []
    packet_snaps = hpd.load_snaps(db, packet_ids)[0] if packet_ids else []
    if any("employee_code" in snap.tokens for snap in letter_snaps):
        stored["employee_code"] = (plan["former"].employee_code if plan.get("former") is not None
                                   else reserve_code(db)) or ""
    ev = HrLifeEvent(id=str(uuid.uuid4()), kind="offer", status="review", entity_id=cand.company,
                     candidate_id=cand.id, subject_name=f"{person['first_name']} {person['last_name']}".strip(),
                     subject_email=cand.email.strip().lower(), setting_id=setting.id, template_id="",
                     inputs=stored, pay=plan["pay"], pay_values=_pay_for(letter_snaps + packet_snaps, pay_values),
                     intake=person, effective_date=d["start_date"], documents=[],
                     created_by=user["email"].lower(), created_at=now, updated_at=now)
    db.add(ev)
    if cand.stage != "offer" and not preview:
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage, to_stage="offer",
                            note=f"Offer started - {setting.name or 'offer letter'}", by_email=user["email"],
                            created_at=now))
        cand.stage = "offer"
        import hiring_decision
        hiring_decision.close(db, cand)      # the decision is made - the offer is out
        tell_hr_offer(db, cand, user["email"], f"with {setting.name or 'an offer letter'}")
    card_from_intake(db, ev)
    db.flush()
    p = hpd.event_plan(db, ev, setting, sender=user["email"], can_see_pay=True)
    hpd.sync_documents(db, ev, setting, p, user["email"].lower())
    return ev, p


def start_packet_after_offer(db: Session, offer: HrLifeEvent, by: str) -> tuple:
    """The offer is signed: the hiring packet (right to work compliance)
    starts by itself - the person is emailed a link to their details form,
    no login, and the documents are generated when they send it. Everything
    HR answered at the offer is carried over. Returns (event, intake token);
    an already started packet is returned as it is, with no token. The
    caller commits."""
    import hr_packet_docs as hpd
    cand = db.query(HrCandidate).filter(HrCandidate.id == offer.candidate_id).first()
    if cand is None or not offer.employee_id:
        raise PacketError("They are not hired yet - the hiring packet starts once the offer letter is signed.", 409)
    # One at a time; a voided, declined or expired one can be started again.
    existing = (db.query(HrLifeEvent)
                .filter(HrLifeEvent.candidate_id == cand.id, HrLifeEvent.kind == "hire",
                        HrLifeEvent.status.in_(OPEN + ("completed",))).first())
    if existing is not None:
        return existing, ""
    d = dict(offer.inputs or {})
    wt = d.get("worker_type") or worker_type_of(d.get("employment_type", ""))
    setting = (packet_choice(db, offer.entity_id or "", "hire", d["hire_packet_id"])
               if d.get("hire_packet_id") else None)
    setting = setting or resolve_setting(db, offer.entity_id or "", "hire", wt, d.get("role_id", ""), d.get("country", ""),
                                         documents_only=True, region=d.get("region", ""))
    entity = db.query(HrEntity).filter(HrEntity.id == offer.entity_id).first() if offer.entity_id else None
    company = entity.name if entity else "this company"
    if setting is None:
        raise PacketError(f"No hiring packet is set up for {kind_of_hire(wt, d.get('country', ''), d.get('region', ''))} at {company} - "
                          f"add one in Settings > Hiring > Hiring Documents.", 409)
    if not is_documents(setting):
        raise PacketError(f'"{setting.name or "The hiring packet"}" is an uploaded-PDF packet, which cannot start by '
                          f'itself - rebuild it from Documents.', 409)
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == offer.employee_id).first()
    due = _paperwork_due(d.get("start_date") or "")
    stored = {k: v for k, v in d.items() if k not in ("hire_packet_id", "verifier_role", "engine")}
    stored.update({"after_offer": True, "offer_event_id": offer.id, "packet_id": setting.id, "due_on": due,
                   "verifier_role": setting.verify_role or "hr", "engine": "documents",
                   "employee_code": (emp.employee_code if emp is not None else "") or d.get("employee_code", "")})
    snaps, _ = hpd.load_snaps(db, hpd.template_ids_for(setting, d, "hire"))
    allowed = hpd.pay_tokens(snaps) | {"salary"}
    now = _now()
    ev = HrLifeEvent(id=str(uuid.uuid4()), kind="hire", status="intake", entity_id=offer.entity_id,
                     candidate_id=cand.id, employee_id=offer.employee_id, subject_name=offer.subject_name,
                     subject_email=(cand.email or offer.subject_email or "").strip().lower(), setting_id=setting.id,
                     template_id="", inputs=stored, pay=dict(offer.pay or {}),
                     pay_values={k: v for k, v in (offer.pay_values or {}).items() if k in allowed},
                     intake={k: v for k, v in (offer.intake or {}).items() if k != "answers"},
                     effective_date=d.get("start_date", ""), documents=[], created_by=offer.created_by or by,
                     created_at=now, updated_at=now)
    db.add(ev)
    token = new_intake_token(ev)
    _stage_note(db, ev, f"Hiring packet started - {cand.first_name} was emailed a link for their details", by=by)
    return ev, token


def intake_link(token: str) -> str:
    from app_url import app_url
    return f"{app_url()}/intake/{token}"


def mail_intake_after_commit(db: Session, ev: HrLifeEvent, token: str) -> str:
    """Email the person their details link once this transaction commits -
    from inside a signing request there is no response to send it after. The
    mail goes from a thread, and only if the link is still on the record (a
    rolled-back start never mails a dead link). Returns the link."""
    import after_saved
    import hr_life_email
    import role_change as rc
    link = intake_link(token)
    subject, html = hr_life_email.intake_email(db, ev, link)
    who = hr_life_email.intake_from(db, ev)
    to, want = ev.subject_email, _token_hash(token)

    # after_commit also fires when a SAVEPOINT inside the signing request
    # commits - before the request itself has. Wait until the link is really
    # on the record; a start that was rolled back never shows up, and nothing
    # is sent. Up to ten minutes: the sealed copies are emailed inside the
    # same signing request, before it commits.
    after_saved.run_when_saved(
        db, lambda s: s.query(HrLifeEvent.id).filter(HrLifeEvent.intake_token_hash == want).first() is not None,
        lambda: rc.send_emails([(to, subject, html, who)]), tries=300, label="details link email")
    return link

# ── the candidate's details link (Oct 14) ────────────────────────────────────
# "Hey, tell me your name, your address, your blah, blah ... You fill it all
# in. Then it generates that hiring paperwork instantly." The link is a
# credential like a signing link: only its sha256 is stored, it dies after
# the offer expires, it is used once, and wrong tokens are throttled per IP.

def _token_hash(token: str) -> str:
    import hashlib
    return hashlib.sha256((token or "").encode()).hexdigest()


def new_intake_token(ev: HrLifeEvent) -> str:
    import secrets
    token = secrets.token_urlsafe(32)
    ev.intake_token_hash = _token_hash(token)
    # The offer's expiry - or, for a packet that follows a signed offer, its own due date.
    ev.intake_expires_on = (ev.inputs or {}).get("due_on") or (ev.inputs or {}).get("offer_expires", "") or ""
    ev.intake_sent_at, ev.intake_submitted_at = _now(), ""
    return token


def intake_by_token(db: Session, token: str, lock: bool = False) -> Optional[HrLifeEvent]:
    if not token or len(token) > 100:
        return None
    q = db.query(HrLifeEvent).filter(HrLifeEvent.intake_token_hash == _token_hash(token))
    return q.with_for_update().first() if lock else q.first()


def _asks(f: dict, field: str) -> bool:
    """Is this question the birthday / the gender, whatever it is called?"""
    return f.get("type") != "heading" and bool({str(f.get("key") or ""), _slug(f.get("label"))} & set(_PROFILE_KEYS[field]))


def intake_standard_fields(prints=(), form=(), country: str = "") -> list:
    """The details every intake form asks, whatever the packet. One the
    packet's documents print is required too - left empty it would stop the
    packet at review as an unfilled detail (Neil, 10/22 56:42). Date of Birth
    and Gender are left to the packet's own question when it has one, the
    address is asked in its parts."""
    asked = {hire_details.address_part(f) for f in form if f.get("required")}      # HR's own Required tick counts
    return [{"key": k, "label": hire_details.label_for(k, country),
             "required": k not in INTAKE_OPTIONAL or k in prints or k in asked}
            for k in INTAKE_FIELDS
            if k != "address" and (k not in ("dob", "gender") or not any(_asks(f, k) for f in form))]


def intake_layout(db: Session, ev: HrLifeEvent, setting) -> dict:
    """{fields, form, sections, country}: every question this packet asks its
    person, each once, in the order HR arranged. An employee's name and
    address are on People already - a promotion asks only its documents' own."""
    import hr_packet_docs as hpd
    view = hpd.event_form(db, ev, setting)
    questions = [f for f in view.details_form if isinstance(f, dict)]
    standard, place = [], (getattr(setting, "country", "") or country_of(db, ev.entity_id))
    if ev.kind in CANDIDATE_KINDS:
        questions = required_form(questions)
        standard = intake_standard_fields(view.tokens, questions, place)
        questions = [f for f in questions if not hire_details.address_part(f)]
    form = [{k: f.get(k) for k in ("key", "label", "type", "required", "options", "last4", "help", "sensitive",
                                   "fromTemplate")} for f in questions]
    return {"fields": standard, "form": form, "country": country_name(place),
            "sections": hire_details.sections(standard, form, getattr(setting, "intake_order", None))}


def required_form(form: list) -> list:
    """The packet's own questions, Date of Birth and Gender required: every
    hire gives both (12/22/2026)."""
    return [{**f, "required": bool(f.get("required")) or _asks(f, "dob") or _asks(f, "gender")} for f in form]


def _private_answer(f: dict, value: str) -> bool:
    """An answer the page never shows back: only that it is saved. Anything
    that reads as an ID or account number counts, whatever HR called it."""
    names = {str(f.get("key") or ""), _slug(f.get("label"))}
    return bool(f.get("sensitive") or f.get("last4")
                or names & {*_PROFILE_KEYS["nationalId"], *_BANK_KEYS["number"], *_PAN_KEYS}
                or (f.get("type") != "date" and len(re.findall(r"\d", str(value))) >= 6))


def intake_public(db: Session, ev: HrLifeEvent, editing: bool = False) -> dict:
    """What the candidate's page shows: no pay, nothing beyond the role. What
    they typed comes back only while the page is theirs to fill in (`editing`:
    Edit My Details) - a used or dead link names nothing."""
    entity = db.query(HrEntity).filter(HrEntity.id == ev.entity_id).first() if ev.entity_id else None
    cand = db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).first() if ev.candidate_id else None
    expired = bool(ev.intake_expires_on) and ev.intake_expires_on < _today()
    state = ("submitted" if ev.intake_submitted_at else "closed" if ev.status != "intake"
             else "expired" if expired else "open")
    state = "open" if editing else state
    import hr_packet_docs as hpd
    setting = hpd.event_setting(db, ev)
    # The packet's Details Form plus every Ask The Person variable of its
    # documents (Oct 14) - one form, each question once.
    layout = intake_layout(db, ev, setting)
    form = layout["form"]
    # What is already known - from the offer, or an earlier round of this
    # form - so the person confirms instead of typing it again. A private
    # answer is only named as saved, never sent back.
    given = {f["key"]: f for f in form if state == "open" and f.get("key") and str(hpd.event_answers(ev).get(f["key"]) or "").strip()}
    known = {k: str((ev.intake or {}).get(k) or "") for k in INTAKE_FIELDS if state == "open" and str((ev.intake or {}).get(k) or "").strip()}
    if not known.get("street") and known.get("address"):
        known.update(hire_details.parts_from_line(known["address"]))
    if state == "open" and layout["fields"] and not known.get("country") and layout["country"]:
        known["country"] = layout["country"]
    answers = {k: hpd.event_answers(ev)[k] for k, f in given.items() if not _private_answer(f, hpd.event_answers(ev)[k])}
    if state == "open":                    # their own email, which the link was sent to
        answers.update({f["key"]: ev.subject_email for f in form if ev.subject_email and not given.get(f.get("key"))
                        and str(f.get("key") or "") in ("email", "email_address", "personal_email")})
    return {"state": state, "company": (entity.legal_name or entity.name) if entity else "",
            "firstName": (cand.first_name if cand else "") or "", "lastName": (cand.last_name if cand else "") or "",
            "phone": (cand.phone if cand else "") or "", "role": (ev.inputs or {}).get("job_title", ""),
            "expiresOn": ev.intake_expires_on or "", "prefill": known,
            "afterOffer": bool((ev.inputs or {}).get("after_offer")), "kind": ev.kind or "",
            # Submit And Continue (11/04/2026): back on this link, they carry on signing.
            "signUrl": hpd.subject_sign_link(db, ev) if ev.intake_submitted_at else "",
            "fields": layout["fields"], "sections": layout["sections"], "answers": answers,
            "savedPrivate": [k for k, f in given.items() if _private_answer(f, hpd.event_answers(ev)[k])],
            # Upload Documents, once the details are saved (12/22/2026).
            "detailsSaved": bool((ev.inputs or {}).get("details_saved_at")),
            "documents": hire_documents.public_rows(db, ev) if state == "open" and not editing else [],
            # The packet's own Details Form (Oct 14) - any country, any field.
            "form": form}


def intake_open(db: Session, ev: HrLifeEvent) -> dict:
    """The page's own facts while the link still takes answers, else a refusal."""
    info = intake_public(db, ev)
    if info["state"] == "submitted":
        raise PacketError("Your details were already sent to HR - thank you.", 409)
    if info["state"] != "open":
        raise PacketError("This link is no longer active - please contact HR.", 410)
    return info


def _save_details(db: Session, ev: HrLifeEvent, info: dict, values: dict) -> None:
    """Check what the person typed and keep it on the packet, the candidate
    card and their profile's name. A private answer left empty stays as saved."""
    import hr_packet_docs as hpd
    values = dict(values or {})
    if str(values.get("street") or "").strip():
        values.pop("address", None)                       # the printed line is made from the parts
    person = clean_intake(values)
    if values.get("same_address") and person.get("address"):
        person["permanent_address"] = person["address"]
    # A page opened before the address had parts sends it on one line.
    whole = bool(person.get("address")) and not person.get("street")
    missing = [f["label"] for f in info["fields"] if f["required"] and not person.get(f["key"])
               and not (whole and f["key"] in (*hire_details.ADDRESS_PARTS, "permanent_address"))]
    if missing:
        raise PacketError("Please fill in: " + ", ".join(missing) + ".")
    typed = dict(values.get("answers") or {})
    # City, State, ZIP... a document asks for are the address' own parts.
    if info["fields"]:
        for f in hpd.form_fields(hpd.event_form(db, ev, hpd.event_setting(db, ev))):
            part = hire_details.address_part(f)
            if part and person.get(part):
                typed[f["key"]] = person[part]
    keep = tuple(k for k in info["savedPrivate"] if not str(typed.get(k) or "").strip())
    try:
        answers = hpd.clean_answers(hpd.event_form(db, ev, hpd.event_setting(db, ev)), typed, hpd.event_answers(ev),
                                    require=True, keep=keep)
    except hpd.PacketProblem as e:
        raise PacketError(str(e))
    left = [f["label"] for f in info["form"] if f.get("key") and f["required"] and not answers.get(f["key"])]
    if left:
        raise PacketError(f"Please fill in {left[0]}.")
    if answers:
        person["answers"] = answers
    ev.intake = person
    if ev.kind in CANDIDATE_KINDS:
        ev.subject_name = f"{person['first_name']} {person['last_name']}".strip()
    ev.updated_at = _now()
    card_from_intake(db, ev)
    _name_on_profile(db, ev)


def _paperwork_due(start: str) -> str:
    """When the paperwork after a signed offer is due: the start date, or two
    weeks from today when that is less than three days away (or passed)."""
    today = datetime.strptime(_today(), "%Y-%m-%d")
    return start if start >= (today + timedelta(days=3)).strftime("%Y-%m-%d") else (today + timedelta(days=14)).strftime("%Y-%m-%d")


def _start_on_profile(db: Session, ev: HrLifeEvent, start: str, by: str) -> None:
    """HR moved the start date while checking the packet of someone already on
    People: it moves there too, as a profile save would do it."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).first() if ev.employee_id else None
    if emp is None or (emp.start_date or "") == start:
        return
    import hr_checklists
    import hr_probation
    old, emp.start_date, emp.updated_at = emp.start_date or "", start, _now()
    hr_probation.on_profile_change(db, emp, by, old)
    hr_checklists.refresh_person(db, emp.id, by)
    _stage_note(db, ev, f"Start date changed from {us_date(old) or 'none'} to {us_date(start)}", by=by)


def _name_on_profile(db: Session, ev: HrLifeEvent) -> None:
    """Someone hired by their signed offer is on People already: the legal
    name they give here is theirs there too, and their Egnyte folder follows,
    so nothing files into a second one."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).first() if ev.employee_id else None
    if emp is None or ev.kind != "hire":
        return
    first, last = ev.intake["first_name"], ev.intake["last_name"]
    legal = f"{emp.first_name or ''} {emp.last_name or ''}".strip()
    was = (emp.display_name or "").strip() or legal
    if (emp.first_name, emp.last_name) == (first, last):
        return
    emp.first_name, emp.last_name = first, last
    if (emp.display_name or "").strip() == legal:
        emp.display_name = f"{first} {last}"
    if was != legal:
        return                                    # known by another name: the folder carries that one
    import after_saved
    import egnyte_wiring
    eid = emp.id
    after_saved.run_when_saved(
        db, lambda s: s.query(NexusEmployee.id).filter(NexusEmployee.id == eid, NexusEmployee.first_name == first,
                                                       NexusEmployee.last_name == last).first() is not None,
        lambda: egnyte_wiring.rename_person_folder(eid, was), tries=30, label="Egnyte folder rename")


def submit_intake(db: Session, ev: HrLifeEvent, values: dict) -> None:
    """The candidate sends their details. When HR asked for documents, the
    details are saved and the page goes on to Upload Documents (finish_intake
    is its Continue); otherwise this is the end of the form. The caller holds
    the row lock; commits."""
    _save_details(db, ev, intake_open(db, ev), values)
    if hire_documents.wanted(ev):
        ev.inputs = {**(ev.inputs or {}), "details_saved_at": _now()}      # reassigned (JSON column)
        db.commit()
        return
    _finish(db, ev, "sent their details")


def finish_intake(db: Session, ev: HrLifeEvent) -> None:
    """Continue on Upload Documents: every Required one is there, so the packet
    opens. The caller holds the row lock; commits."""
    if not intake_open(db, ev)["detailsSaved"]:
        raise PacketError("Please save your details first.", 409)
    left = hire_documents.missing(db, ev)
    if left:
        raise PacketError("Please upload: " + ", ".join(left) + ".")
    hire_documents.queue(db, ev)
    _finish(db, ev, "sent their details and documents")


def signer_edit(db: Session, req: HrSignRequest, party: HrSignParty) -> Optional[HrLifeEvent]:
    """Edit My Details (12/22/2026): the hiring packet this signer may still
    correct their own details on - theirs, after a signed offer, past the
    consent and the one-time code, and nobody has signed it. Else None."""
    from routers import esign
    if (req.link_kind or "") != "life_event" or req.status != "pending" or party.kind != "external" \
            or (party.access_code or "").strip():
        return None
    ev = db.query(HrLifeEvent).filter(HrLifeEvent.id == req.link_id).first()
    if (ev is None or ev.kind != "hire" or ev.sign_request_id != req.id or not (ev.inputs or {}).get("after_offer")
            or (ev.inputs or {}).get("in_person") or party.email != (ev.subject_email or "").lower()
            or esign._gate_state(db, req, party)):
        return None
    signed = db.query(HrSignParty.id).filter(HrSignParty.request_id == req.id, HrSignParty.status == "signed").first()
    return None if signed else ev


def save_signer_edit(db: Session, ev: HrLifeEvent, req: HrSignRequest, values: dict) -> None:
    """The details changed, so the documents do: the unsigned envelope is
    voided (what was typed in it goes with it) and the packet is made again.
    Not through the void hook - that one closes the whole packet. The caller
    holds both row locks; commits."""
    from routers import esign
    _save_details(db, ev, intake_public(db, ev, editing=True), values)
    req.status = "voided"
    db.query(HrSignParty).filter(HrSignParty.request_id == req.id).update({HrSignParty.draft_values: {}})
    esign._log(db, req.id, "voided", f"{ev.subject_name} corrected their details - a new packet replaces this one")
    ev.sign_request_id, ev.verified_by, ev.verified_at = "", "", ""
    _finish(db, ev, "corrected their details")


def _finish(db: Session, ev: HrLifeEvent, did: str) -> None:
    """Generate the documents and open them for signing, else HR's review. Commits."""
    import hr_packet_docs as hpd
    ev.intake_submitted_at = ev.updated_at = _now()
    ev.status = "review"
    _stage_note(db, ev, f"{ev.subject_name} {did} - documents generated", by="candidate")
    setting = hpd.event_setting(db, ev)
    db.flush()
    if setting is not None:
        try:
            p = hpd.event_plan(db, ev, setting, sender=ev.created_by, can_see_pay=True)
            hpd.sync_documents(db, ev, setting, p, ev.created_by)
            db.commit()                  # their details and the documents are kept whatever comes next
            # Submit And Continue (11/04/2026): straight on to signing, else HR's review as before.
            if not hpd.release_after_intake(db, ev, setting, hpd.event_plan(db, ev, setting, sender=ev.created_by,
                                                                            can_see_pay=True)):
                _ask_verifier(db, ev, p)
        except Exception as e:   # noqa: BLE001 - the details are kept; HR sees the problem on review
            print(f"[life-events] intake {ev.id}: documents not generated: {type(e).__name__}: {e}")
            _notify(db, ev.created_by, f"Details Received - {ev.subject_name}",
                    "Their details are saved, but the documents could not be generated - open the packet to see why.", ev, priority=1)
    db.commit()


def refresh_due(ev: HrLifeEvent) -> None:
    """The packet that follows a signed offer is paperwork, not an offer: its
    date never strands it. Asking again or sending it with less than three
    days left gives it two more weeks."""
    d = dict(ev.inputs or {})
    if not d.get("after_offer"):
        return
    today = datetime.strptime(_today(), "%Y-%m-%d")
    if (d.get("due_on") or "") < (today + timedelta(days=3)).strftime("%Y-%m-%d"):
        d["due_on"] = (today + timedelta(days=14)).strftime("%Y-%m-%d")
        ev.inputs = d                       # reassigned, never mutated in place (JSON column)


def reopen_intake(db: Session, ev: HrLifeEvent, by: str) -> str:
    """Ask the candidate again (a typo, an expired link): a fresh link, the
    old one dead. The packet goes back to waiting on details. Commits."""
    if ev.kind != "hire" or ev.status not in ("intake", "review"):
        raise PacketError("Only a hiring packet that has not been sent can ask for details again.", 409)
    refresh_due(ev)
    exp = (ev.inputs or {}).get("due_on") or (ev.inputs or {}).get("offer_expires") or ""
    if exp and exp < _today():
        raise PacketError("The link's date has passed - change Offer Expires first.", 409)
    token = new_intake_token(ev)
    ev.status, ev.updated_at = "intake", _now()
    ev.inputs = {k: v for k, v in (ev.inputs or {}).items() if k != "details_saved_at"}     # details first again
    _stage_note(db, ev, f"Details link sent again to {ev.subject_email}", by=by)
    db.commit()
    return token


def _phone(db: Session, value, company: str, own: str = "") -> str:
    """A typed phone in the one standard form (Neil, 12/29/2026,
    phone_format.py); no code = the person's country, else the company's."""
    from phone_format import standard
    if not str(value or "").strip():
        return ""
    country = (own or "").strip()
    if not country and company:
        country = db.query(HrEntity.country).filter(HrEntity.id == company).scalar() or ""
    return standard(str(value), country)


def card_from_intake(db: Session, ev: HrLifeEvent) -> None:
    """The legal name and phone given for the packet become the candidate
    card's, so the hire is created with what the person signs as."""
    if ev.kind not in CANDIDATE_KINDS or not ev.candidate_id:
        return
    cand = db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).first()
    i = ev.intake or {}
    if cand is not None:
        cand.first_name = i.get("first_name") or cand.first_name
        cand.last_name = i.get("last_name") or cand.last_name
        cand.phone = _phone(db, i.get("phone"), cand.company) or cand.phone
        cand.updated_at = _now()


def _ask_verifier(db: Session, ev: HrLifeEvent, p: dict) -> None:
    v = p["verifier"]
    if v.get("email"):
        _notify(db, v["email"], f"Ready to Verify - {EVENT_TITLES.get(ev.kind, 'Packet')} for {ev.subject_name}",
                f"The documents are generated. Check them and click Verify And Send - nothing goes to "
                f"{ev.subject_name} until you do.", ev, priority=1, review=True)
        _mail_promotion_approval(db, ev, v["email"])
    ask_sign_once(db, ev, p)


def promotion_approval_email(db: Session, ev: HrLifeEvent) -> tuple:
    """(subject, html) asking the verifier to approve a promotion someone else
    started. Never the pay: the email names the person, the change and who
    asked - the letter itself is opened in Nexus."""
    import role_change as rc
    from app_url import app_url
    from hr_packet_docs import name_of
    d = ev.inputs or {}
    what = CHANGE_TYPES.get(d.get("change_type"), "Promotion")
    by = name_of(db, ev.created_by) or "Their manager"
    first = (ev.subject_name or "them").split(" ")[0]
    subject = f"{what} to approve - {ev.subject_name}"
    html = rc._email(
        subject,
        f"{by} started a {what.lower()} for {ev.subject_name}. The letter is generated and waiting for you: "
        f"check it and click Verify And Send. Nothing goes to {first} until you do.",
        [("Person", ev.subject_name or ""), ("Now", d.get("old_title") or ""), ("Becomes", d.get("job_title") or ""),
         ("Effective", us_date(ev.effective_date or "")), ("Reason", d.get("reason") or ""), ("Started By", by)],
        "Check And Send", f"{app_url()}/hr/{review_sub(ev)}",
        "You get this because you verify this company's promotion letters. It is also under Dashboard > Approvals "
        "and in your Daily Briefing until it is sent or voided.",
        company=db.query(HrEntity).filter(HrEntity.id == ev.entity_id).first() if ev.entity_id else None)
    return subject, html


def _mail_promotion_approval(db: Session, ev: HrLifeEvent, to: str) -> None:
    """A promotion its verifier did not start themselves - their manager did -
    is emailed to them as well as belled (Pranshu, 12/18/2026: "HR should
    receive an email to approve the promotion"). Sent once the letter is
    really saved, from a thread; a mail failure never loses the letter."""
    if ev.kind != "promotion" or not to or to.lower() == (ev.created_by or "").lower():
        return
    import after_saved
    import role_change as rc
    subject, html = promotion_approval_email(db, ev)
    eid = ev.id
    after_saved.run_when_saved(
        db, lambda s: s.query(HrLifeEvent.id).filter(HrLifeEvent.id == eid).first() is not None,
        lambda: rc.send_emails([(to, subject, html)]), tries=30, label="promotion approval email")


def ask_sign_once(db: Session, ev: HrLifeEvent, p: dict) -> None:
    """Signs Once (Oct 14): a new HR contact / signatory has not signed this
    packet yet - ask them, once."""
    for s in p.get("signOnce") or []:
        if not s["signed"] and s.get("email"):
            _notify(db, s["email"], f"Sign Once - {EVENT_TITLES.get(ev.kind, 'Packet')} for {ev.subject_name}",
                    f"You now sign this packet for the company ({s['roleLabel']}). Open it and click Sign Once - "
                    f"your signature then goes on every packet automatically.", ev, priority=1, review=True)


def patch_values(db: Session, ev: HrLifeEvent, user: dict, body: dict, *, can_see_pay: bool) -> None:
    """HR corrects what the documents print before they go out: the offer
    (never the role - the role decides which packet goes; void and start
    again for another role), the person's details, the timings, the job
    description, custom values, and pay (Pay & Benefits only). The documents
    regenerate. The caller holds the row lock; this commits."""
    import hr_packet_docs as hpd
    if ev.status not in ("review",):
        raise PacketError(f"This packet is {ev.status.replace('_', ' ')} - it can no longer be changed.", 409)
    setting = hpd.event_setting(db, ev)
    if setting is None:
        raise PacketError("This packet's settings were deleted - void it and start again.", 409)
    inputs = dict(ev.inputs or {})
    new = body.get("inputs") or {}
    if "role_id" in new and (new.get("role_id") or "") != (inputs.get("role_id") or ""):
        raise PacketError("The role decides which packet goes - void this packet and start again for another role.")
    for k in ("start_date", "offer_expires", "manager_email", "employment_type", "effective_date", "last_day",
              "responsibilities", "job_title", "work_location"):
        if k in new:
            inputs[k] = str(new.get(k) or "").strip()[:4000 if k == "responsibilities" else 200]
    if any(k in new for k in ("work_start", "work_end", "work_days", "timings_text", "jd_template_id")):
        merged = {**{k: inputs.get(k) for k in ("work_start", "work_end", "work_days", "timings_text", "jd_template_id")},
                  **{k: new[k] for k in ("work_start", "work_end", "work_days", "timings_text", "jd_template_id") if k in new}}
        opts = four_options(merged)
        _check_jd(db, opts["jd_template_id"])
        inputs.update(opts)
    if "extra_docs" in new:
        # Additional Documents, picked on the offer's review (Pranshu, 12/18/2026).
        if ev.kind not in hpd.TAKES_DOCS:
            raise PacketError("Documents are added on an offer, a promotion letter or a separation package - this packet follows its own settings.", 409)
        inputs["extra_docs"] = extra_docs(db, new.get("extra_docs"), ev.id)
        # A document taken off takes its wording for this hire with it.
        gone = set((ev.inputs or {}).get("extra_docs") or []) - set(inputs["extra_docs"])
        if gone and inputs.get("own_wording"):
            inputs["own_wording"] = {k: v for k, v in inputs["own_wording"].items() if k not in gone}
    if "extra" in (body or {}):
        inputs["extra"] = {str(k): str(v).strip()[:2000] for k, v in (body.get("extra") or {}).items()
                           if re.fullmatch(r"[a-z0-9_]+(\.[a-z0-9_]+)*", str(k)) and str(v or "").strip()}
    if ev.kind in CANDIDATE_KINDS:
        if inputs.get("manager_email") and not db.query(NexusEmployee).filter(
                NexusEmployee.work_email == inputs["manager_email"].lower()).first():
            raise PacketError("The manager must be someone in Nexus People.")
        # After a signed offer its expiry is history: only the start date still moves.
        after = bool(inputs.get("after_offer"))
        for k, label in (("start_date", "start date"), *(() if after else (("offer_expires", "offer expiry"),))):
            try:
                datetime.strptime(inputs.get(k, ""), "%Y-%m-%d")
            except ValueError:
                raise PacketError(f"The {label} is not a valid date.")
        if not after and expires_after_start(inputs["start_date"], inputs["offer_expires"]):
            raise PacketError("The offer must expire on or before the start date.")
        if after and inputs["start_date"] != (ev.effective_date or ""):
            inputs["due_on"] = _paperwork_due(inputs["start_date"])
            _start_on_profile(db, ev, inputs["start_date"], user["email"])
        ev.effective_date = inputs["start_date"]
    if "details" in (body or {}):
        # Never emptied from here: someone who may not see them sends nothing back.
        person = {**{k: v for k, v in (ev.intake or {}).items() if k in ("dob", "gender")},
                  **clean_intake(body.get("details"))}
        if ev.kind in CANDIDATE_KINDS and (not person.get("first_name") or not person.get("last_name")):
            raise PacketError("Enter their legal first and last name.")
        # The Details Form answers: someone without Pay & Benefits never saw
        # the Sensitive ones, so theirs are kept exactly as they were.
        old = hpd.event_answers(ev)
        form = hpd.form_view(db, setting, hpd.template_ids_for(setting, inputs, ev.kind))
        try:
            answers = hpd.clean_answers(form, (body.get("details") or {}).get("answers"), old,
                                        keep=() if can_see_pay else tuple(hpd.sensitive_keys(form)))
        except hpd.PacketProblem as e:
            raise PacketError(str(e))
        if person.get("address") != (ev.intake or {}).get("address"):
            # A new address line: the packet's own City, State and ZIP follow it, unless HR typed those too.
            parts = {**hire_details.parts_from_line(person.get("address", "")), **person}
            for f in hpd.form_fields(form):
                part = hire_details.address_part(f)
                if part and answers.get(f["key"]) == old.get(f["key"]):
                    answers = {**{k: v for k, v in answers.items() if k != f["key"]},
                               **({f["key"]: parts[part]} if parts.get(part) else {})}
        if answers:
            person["answers"] = answers
        ev.intake = person
        if ev.kind in CANDIDATE_KINDS:
            ev.subject_name = f"{person['first_name']} {person['last_name']}".strip()
            card_from_intake(db, ev)
            if inputs.get("after_offer"):
                _name_on_profile(db, ev)
    if "pay" in (body or {}) or "pay_values" in (body or {}):
        if not can_see_pay:
            raise PacketError("Entering pay needs Pay & Benefits access.", 403)
        if "pay" in body:
            try:
                ev.pay = (company_pay(db, ev.entity_id, body.get("pay")) if ev.kind in CANDIDATE_KINDS
                          else clean_pay(body.get("pay")))
            except ValueError as e:
                raise PacketError(str(e))
        if "pay_values" in body:
            ev.pay_values = (_pay_for(offer_pay_snaps(db, setting, inputs), body.get("pay_values")) if ev.kind == "offer"
                             else clean_pay_values(db, setting, body.get("pay_values"), inputs.get("jd_template_id", ""), inputs))
    ev.inputs = inputs
    ev.updated_at = _now()
    db.flush()
    p = hpd.event_plan(db, ev, setting, sender=user["email"], can_see_pay=True)
    hpd.sync_documents(db, ev, setting, p, user["email"].lower())
    db.commit()


def void_open(db: Session, ev: HrLifeEvent, actor: str) -> None:
    """Void a packet that was never sent (waiting on details or on review):
    its documents are archived, nothing reaches Nexus Sign. Commits."""
    from models import Document
    if ev.status not in ("intake", "review"):
        raise PacketError(f"This packet is already {ev.status}.", 409)
    ids = [d.get("documentId") for d in (ev.documents or []) if d.get("documentId")]
    if ids:
        db.query(Document).filter(Document.id.in_(ids)).update(
            {"status": "archived", "archived_at": _now()}, synchronize_session=False)
    ev.status, ev.updated_at = "voided", _now()
    _stage_note(db, ev, f"{EVENT_TITLES.get(ev.kind, 'Packet')} voided by {actor} before it was sent", by=actor)
    db.commit()


def sender_party_id(db: Session, ev: HrLifeEvent, email: str) -> str:
    """The party THIS viewer signs as right now, if it is their turn - HR's
    own signature at send, or the manager's on a promotion letter - so Sign
    Now is on the person's card instead of buried in Documents."""
    if ev.status not in ACTIVE or not ev.sign_request_id:
        return ""
    req = db.query(HrSignRequest).filter(HrSignRequest.id == ev.sign_request_id).first()
    if not req or req.status != "pending":
        return ""
    p = (db.query(HrSignParty)
         .filter(HrSignParty.request_id == ev.sign_request_id, HrSignParty.email == (email or "").lower(),
                 HrSignParty.status.in_(("waiting", "notified", "viewed")))
         .order_by(HrSignParty.ordinal).first())
    if not p or p.kind != "internal":
        return ""
    if (req.routing or "sequential") == "sequential" and p.ordinal != (req.current_order or 1):
        return ""
    return p.id


# ── Nexus Sign callbacks (routers/esign.py _link_hook) ───────────────────────

def _for(db: Session, req: HrSignRequest) -> Optional[HrLifeEvent]:
    if not req.link_id:
        return None
    ev = db.query(HrLifeEvent).filter(HrLifeEvent.id == req.link_id).with_for_update().first()
    # Only the event's CURRENT envelope moves it: a late hook from an envelope
    # that was replaced must never complete (or decline) the new one.
    if ev is not None and ev.sign_request_id and ev.sign_request_id != req.id:
        return None
    return ev


def _stage_note(db: Session, ev: HrLifeEvent, note: str, by: str = "") -> None:
    if ev.kind not in CANDIDATE_KINDS or not ev.candidate_id:
        return
    cand = db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).first()
    if cand:
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage,
                            to_stage=cand.stage, note=note, by_email=by or ev.created_by,
                            created_at=_now()))


def hr_contact(db: Session, entity_id: str) -> str:
    """The company's first HR contact, lower-cased ('' = none set)."""
    return next(iter(hr_contacts(db, entity_id)), "")


def hr_contacts(db: Session, entity_id: str) -> list:
    """Every HR contact of the company: Settings takes several, comma-separated."""
    import hr_access
    return hr_access.hr_contacts(db, entity_id or "")


def tell_hr_offer(db: Session, cand: HrCandidate, by: str, how: str = "", told: str = "") -> None:
    """The company's HR contact hears when a candidate moves to Offer (Neil,
    12/09/2026: "does HR get a notification when it moves from decision to
    offer? If not, it should") - unless they made the move themselves. The
    bell opens the candidate's card. `told`: someone just told another way."""
    from hr_packet_docs import name_of
    from routers.hr import _hr_notify, hiring_bell_action
    name = f"{cand.first_name} {cand.last_name}".strip()
    role = cand.role_title or cand.department or "candidate"
    for to in hr_contacts(db, cand.company):
        if to not in ((by or "").strip().lower(), told):
            _hr_notify(db, to, f"Moved To Offer - {name}",
                       f"{name_of(db, by) or 'Someone'} moved {name} ({role}) to Offer{f' {how}' if how else ''}.",
                       ref_id=cand.id, requested_by=by, action=hiring_bell_action(db, to, cand))


def sealed_copy_to(db: Session, req) -> list:
    """[(name, email)] who also get the signed copy by email, besides the
    sender and the signers: a signed OFFER LETTER goes to the company's HR
    contact (Neil, 12/09/2026: "HR should get a notification and a copy of
    this offer letter")."""
    from hr_packet_docs import name_of
    ev = db.query(HrLifeEvent).filter(HrLifeEvent.sign_request_id == req.id).first()
    return [(name_of(db, to) or to, to) for to in (hr_contacts(db, ev.entity_id) if ev is not None and ev.kind == "offer" else [])]


# ── a document reworded for one candidate (Neil, 12/09/2026) ─────────────────
# The letter and job description of an offer may differ for one person - a
# line on their hours, one duty more. The wording is kept on the offer
# (inputs["own_wording"] = {template id: content}); the template in Documents
# and every other candidate's documents stay as they are.

def _own_wording_row(db: Session, ev: HrLifeEvent, document_id: str) -> tuple:
    import hr_packet_docs as hpd
    entry = next((e for e in (ev.documents or []) if e.get("documentId") == document_id), None)
    if entry is None:
        raise PacketError("That document is not part of this offer.", 404)
    if entry.get("templateId") not in hpd.own_wording_templates(ev):
        raise PacketError("Only an offer's documents can be changed for one candidate - the other packets "
                          "follow their templates in Documents.", 409)
    # A PDF template (12/18/2026) is a file with fields on it: there is no
    # wording to change, and typed text must never take the form's place.
    import pdf_templates
    from models import Document
    made = db.query(Document).filter(Document.id == document_id).first()
    if made is not None and pdf_templates.is_pdf(made.content):
        raise PacketError("This document is a PDF form - its page cannot be reworded. Change its fields under "
                          "Documents > Templates.", 409)
    return entry, hpd


def own_wording_read(db: Session, ev: HrLifeEvent, document_id: str) -> dict:
    from models import Document
    entry, _hpd = _own_wording_row(db, ev, document_id)
    row = db.query(Document).filter(Document.id == document_id).first()
    return {"title": entry.get("title", ""), "content": (row.content if row is not None else {}) or {},
            "reworded": entry.get("templateId") in ((ev.inputs or {}).get("own_wording") or {}),
            "editable": ev.status == "review"}


# An Additional Document of an offer may be reworded for the hire too
# (Pranshu, 12/18/2026: "it should have the edit option same as for read the
# document"). It is not one of the offer's own documents - it goes out with
# the hiring packet - so it is read from its template and kept under the same
# inputs["own_wording"], which the packet that follows the offer carries over
# and prints from (hr_packet_docs.event_plan).

def _added_snap(db: Session, ev: HrLifeEvent, template_id: str):
    import hr_packet_docs as hpd
    if ev.kind != "offer" or template_id not in ((ev.inputs or {}).get("extra_docs") or []):
        raise PacketError("That document was not added to this offer.", 404)
    snaps, problems = hpd.load_snaps(db, [template_id])
    if not snaps:
        raise PacketError(problems[0] if problems else "That template is archived or gone - take it off and pick another.", 409)
    import pdf_templates
    if pdf_templates.is_pdf(snaps[0].content):
        raise PacketError("This document is a PDF - its page cannot be reworded.", 409)
    return snaps[0]


MAX_ADDED_DOCS = 10


def add_uploaded_doc(db: Session, ev: HrLifeEvent, user: dict, blob: bytes, filename: str, *, can_see_pay: bool) -> None:
    """Upload a PDF as an Additional Document for this person alone (Neil,
    12/22/2026: "she has some custom things she just wants to do an upload").
    Kept as a PDF template tied to this event and out of the library, so the
    packet carries it like any other document. The caller holds the row lock;
    patch_values commits."""
    import pdf_templates
    from models import DocTemplate, DocTemplateVersion
    from hr_packet_docs import ONE_OFF, TAKES_DOCS
    from routers.documents import _publish
    if ev.status != "review" or ev.kind not in TAKES_DOCS:
        raise PacketError("Documents are added while an offer, a promotion letter or a separation package is being reviewed.", 409)
    now_added = list((ev.inputs or {}).get("extra_docs") or [])
    if len(now_added) >= MAX_ADDED_DOCS:
        raise PacketError(f"Up to {MAX_ADDED_DOCS} documents can be added - take one off first.", 409)
    try:
        content = pdf_templates.clean_content({}, pdf_templates.store(blob, filename or "document.pdf"))
    except pdf_templates.PdfTemplateProblem as e:
        raise PacketError(str(e))
    by, now = user["email"].lower(), _now()
    name = _safe_name(re.sub(r"\.pdf$", "", filename or "", flags=re.I))
    tpl = DocTemplate(id=str(uuid.uuid4()), name=name, category="general", tags=[ev.id], content=content, field_defs=[],
                      department="", doc_type="document", signer_roles=[], status=ONE_OFF, version=1,
                      created_by=by, created_at=now, updated_by=by, updated_at=now)
    db.add(tpl)
    db.flush()
    db.add(DocTemplateVersion(id=str(uuid.uuid4()), template_id=tpl.id, version_no=1, content=content,
                              edited_by=by, edited_at=now, note="Uploaded for one hire"))
    db.flush()
    _publish(db, tpl, by)
    db.flush()
    patch_values(db, ev, user, {"inputs": {"extra_docs": [*now_added, tpl.id]}}, can_see_pay=can_see_pay)


def added_wording_read(db: Session, ev: HrLifeEvent, template_id: str) -> dict:
    snap = _added_snap(db, ev, template_id)
    own = ((ev.inputs or {}).get("own_wording") or {}).get(template_id)
    return {"title": snap.name, "content": own if isinstance(own, dict) else snap.content,
            "reworded": isinstance(own, dict), "editable": ev.status == "review"}


def added_wording_save(db: Session, ev: HrLifeEvent, user: dict, template_id: str, content) -> None:
    """Keep `content` as this hire's wording of an Additional Document (None =
    back to the template's). The caller holds the row lock; this commits."""
    import json
    import hr_packet_docs as hpd
    from routers.documents import as_pages, signature_roles
    snap = _added_snap(db, ev, template_id)
    if ev.status != "review":
        raise PacketError(f"This offer is {ev.status.replace('_', ' ')} - its documents can no longer be changed.", 409)
    own = dict((ev.inputs or {}).get("own_wording") or {})
    if content is None:
        own.pop(template_id, None)
    else:
        if not isinstance(content, dict):
            raise PacketError("That is not a document.")
        clean = as_pages(content)
        if len(json.dumps(clean)) > hpd.MAX_OWN_WORDING:
            raise PacketError("That document is too long to keep.", 413)
        if set(signature_roles(clean)) != set(snap.signature_roles):
            raise PacketError("Keep the signature spot as it is - who signs this document is set on the template.")
        own[template_id] = clean
    ev.inputs = {**(ev.inputs or {}), "own_wording": own}      # reassigned, never mutated in place (JSON column)
    ev.updated_at = _now()
    _stage_note(db, ev, (f"{snap.name} changed for this candidate only" if content is not None
                         else f"{snap.name} put back to its template's wording"), by=user["email"])
    db.commit()


def own_wording_save(db: Session, ev: HrLifeEvent, user: dict, document_id: str, content) -> None:
    """Keep `content` as this candidate's job description (None = back to the
    role's own wording). The documents regenerate. The caller holds the row
    lock; this commits."""
    import json
    from routers.documents import as_pages, signature_roles
    entry, hpd = _own_wording_row(db, ev, document_id)
    if ev.status != "review":
        raise PacketError(f"This offer is {ev.status.replace('_', ' ')} - its documents can no longer be changed.", 409)
    setting = hpd.event_setting(db, ev)
    if setting is None:
        raise PacketError("This packet's settings were deleted - void it and start again.", 409)
    tid = entry["templateId"]
    own = dict((ev.inputs or {}).get("own_wording") or {})
    if content is None:
        own.pop(tid, None)
    else:
        if not isinstance(content, dict):
            raise PacketError("That is not a document.")
        clean = as_pages(content)
        if len(json.dumps(clean)) > hpd.MAX_OWN_WORDING:
            raise PacketError("That document is too long to keep.", 413)
        # Who signs it does not change with the wording: the same signature spots, no more, no fewer.
        snaps, _ = hpd.load_snaps(db, [tid])
        was = set(hpd.signed_snaps(setting, snaps)[0].signature_roles) if snaps else set()
        if set(signature_roles(clean)) != was:
            raise PacketError("Keep the signature spot as it is - who signs this document is set on the template.")
        own[tid] = clean
    ev.inputs = {**(ev.inputs or {}), "own_wording": own}      # reassigned, never mutated in place (JSON column)
    db.flush()
    p = hpd.event_plan(db, ev, setting, sender=ev.created_by or user["email"], can_see_pay=True)
    hpd.sync_documents(db, ev, setting, p, user["email"].lower())
    ev.updated_at = _now()
    title = entry.get("title") or "The document"
    _stage_note(db, ev, (f"{title} changed for this candidate only" if content is not None
                         else f"{title} put back to its template's wording"), by=user["email"])
    db.commit()


def review_sub(ev: HrLifeEvent) -> str:
    """Where a packet waiting to be checked opens: that packet's own review
    (Neil, 12/23/2026), or a candidate's card, which holds it."""
    return f"hr-hiring-{ev.candidate_id}" if ev.kind in CANDIDATE_KINDS and ev.candidate_id else f"hr-review-{ev.id}"


def _notify(db: Session, to: str, title: str, body: str, ev: HrLifeEvent, priority: int = 0,
            review: bool = False) -> None:
    from routers.hr import _hr_notify
    # A hiring bell opens the candidate's own card - the next step is on it
    # (Neil, 12/09/2026: "when we click on that, it should take us directly to
    # the next steps") - never the Hiring list to search.
    if review or (ev.kind in CANDIDATE_KINDS and ev.candidate_id):
        sub = review_sub(ev)
    else:
        sub = "hr-hiring" if ev.kind in CANDIDATE_KINDS and not ev.employee_id else "hr-people"
    _hr_notify(db, to, title, body, ref_id=ev.id, requested_by="nexus-sign",
               action={"view": "hr", "sub": sub}, priority=priority)


def on_progress(db: Session, req: HrSignRequest) -> None:
    """HR has signed -> the person is invited: the packet is now 'sent'.
    Nexus Sign calls this right after a party is marked done and BEFORE it
    moves the turn on, so the test is "everyone ahead of the person is done",
    not the turn number."""
    ev = _for(db, req)
    if not ev or ev.status != "awaiting_sender":
        return
    parties = db.query(HrSignParty).filter(HrSignParty.request_id == req.id).all()
    subject = next((p for p in parties if p.email == (ev.subject_email or "").lower()), None)
    if subject is None:
        return
    # Everyone who acts before the person - signers and, on a packet built
    # from Documents, approvers too - must be done (Oct 14).
    done = {"signer": "signed", "countersigner": "signed", "witness": "signed", "approver": "approved"}
    ahead = [p for p in parties if p.ordinal < subject.ordinal and (p.party_role or "signer") in done]
    if all(p.status == done[p.party_role or "signer"] for p in ahead):
        ev.status = "sent"
        ev.updated_at = _now()
        _stage_note(db, ev, f"Company signed off - {ev.subject_name} invited to sign")


def hold_for_company(db: Session, req: HrSignRequest) -> None:
    """The person has signed their hiring packet and only the company is left:
    it no longer expires. Its date is their start date, but HR signs the I-9's
    Section 2 up to 3 business days AFTER that - the night in between expired
    the packet and threw away everything the person had signed. HR still
    hears when Section 2 is due (federal_progress)."""
    if not req.expires_on:
        return
    ev = _for(db, req)
    if ev is None or ev.kind != "hire":
        return
    acting = [p for p in db.query(HrSignParty).filter(HrSignParty.request_id == req.id).all()
              if (p.party_role or "signer") != "cc"]
    done = ("signed", "approved", "acknowledged")
    subject = [p for p in acting if p.email == (ev.subject_email or "").lower()]
    if not subject or any(p.status not in done for p in subject) or all(p.status in done for p in acting):
        return
    from routers import esign
    was, req.expires_on = us_date(str(req.expires_on)[:10]), ""
    esign._log(db, req.id, "expiration_changed",
               f"no expiration date (was {was}) - {ev.subject_name} has signed, the company signs next")


def on_declined(db: Session, req: HrSignRequest, party, reason: str = "") -> None:
    ev = _for(db, req)
    if not ev or ev.status not in ACTIVE:
        return
    ev.status = "declined"
    ev.decline_reason = (reason or "")[:500]
    ev.updated_at = _now()
    who = getattr(party, "name", "") or "A signer"
    _stage_note(db, ev, f"{EVENT_TITLES[ev.kind]} declined by {who}" + (f": {reason}" if reason else ""))
    _notify(db, ev.created_by, f"{EVENT_TITLES[ev.kind]} Declined - {ev.subject_name}",
            f"{who} declined \"{req.title}\"." + (f" Reason: {reason}" if reason else "")
            + " Fix what is needed and send it again.", ev)


def on_voided(db: Session, req: HrSignRequest, actor: str = "") -> None:
    ev = _for(db, req)
    if not ev or ev.status not in ACTIVE:
        return
    ev.status = "voided"
    ev.updated_at = _now()
    _stage_note(db, ev, f"{EVENT_TITLES[ev.kind]} voided by {actor or 'HR'}", by=actor)
    if ev.kind == "separation" and ev.apply_status == "scheduled":
        # Voiding the paperwork in Nexus Sign is not canceling the offboarding
        # - the person is still leaving on the day. Say so, in case it was.
        _notify(db, ev.created_by, f"Separation Package Voided - {ev.subject_name}",
                f"The package was voided by {actor or 'HR'}, but the offboarding is still scheduled: "
                f"{ev.subject_name} is marked Left after {us_date(ev.effective_date)}. If they are staying, "
                f"use Cancel Offboarding on their profile; to send new paperwork, run Offboard again.", ev)


def on_expired(db: Session, req: HrSignRequest) -> None:
    """The envelope passed its date unsigned. The event follows it, and the
    sender is told - an offer that quietly expired is a candidate nobody
    calls back."""
    ev = _for(db, req)
    if not ev or ev.status not in ACTIVE:
        return
    ev.status = "expired"
    ev.updated_at = _now()
    _stage_note(db, ev, f"{EVENT_TITLES[ev.kind]} expired unsigned")
    _notify(db, ev.created_by, f"{EVENT_TITLES[ev.kind]} Expired - {ev.subject_name}",
            f"\"{req.title}\" passed its signing date without every signature. Send it again if it still stands.", ev)


def _apply_hire(db: Session, ev: HrLifeEvent, req: HrSignRequest) -> None:
    """The packet is signed: the candidate is hired. Same function Mark Hired
    uses, so a signed packet and a manual hire build the same employee."""
    from routers.hr import create_employee_from_candidate
    cand = (db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id)
            .with_for_update().first())
    if not cand:
        ev.apply_note = "The candidate was deleted before the packet was signed - nobody was hired."
        return
    if cand.stage == "rejected":
        # The pipeline refuses to reject a candidate while their packet is
        # out (routers/hr.py), so this is a belt for a changed record: a
        # signature must never hire someone HR closed. HR decides.
        ev.apply_note = "Signed after the candidate was rejected - NOT hired. Reopen them and Mark Hired By Hand if the offer stands."
        _notify(db, ev.created_by, f"{ev.subject_name} Signed a Packet After Being Rejected",
                "The signed packet is in Nexus Sign, but they were not hired because the candidate is Rejected. "
                "Reopen them and Mark Hired By Hand if the offer still stands.", ev, priority=1)
        return
    emp = (db.query(NexusEmployee).filter(NexusEmployee.id == cand.employee_id).first()
           if cand.employee_id else None)
    details = ev.inputs or {}
    what = EVENT_TITLES.get(ev.kind, "Packet")
    new_hire = emp is None
    if emp is None:
        emp = create_employee_from_candidate(db, cand, ev.created_by, details=details)
        note = (f"{what} signed - rehired on their existing record" if details.get("rehire_employee_id")
                else f"{what} signed - hired automatically")
    elif details.get("after_offer"):
        note = f"{what} signed - their paperwork is complete"
    else:
        note = f"{what} signed (already hired)"
    rounds = []
    if cand.stage != "hired":
        from models import HrInterview
        rounds = db.query(HrInterview).filter(HrInterview.candidate_id == cand.id, HrInterview.status == "scheduled").all()
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage,
                            to_stage="hired", note=note, by_email=ev.created_by, created_at=_now()))
        cand.stage = "hired"
        # Hired: nothing left to screen or interview (as Mark Hired By Hand does).
        import bell_settle
        import hiring_screening
        from routers.hr_interviews import INTERVIEW_ASK
        hiring_screening.close(db, cand)
        bell_settle.settle(db, ref_id=cand.id, types=("custom_alert",), title_prefixes=(INTERVIEW_ASK,))
    cand.updated_at = _now()
    if ev.pay and not letter_pay_differs(ev):       # words that say another figure: HR enters it (_flag_pay)
        if not (emp.compensation or {}).get("base"):
            emp.compensation = compensation_from_pay(ev.pay, ev.effective_date or "")
            from routers.hr import adopt_pending_pay
            adopt_pending_pay(db, emp, ev.created_by)
        elif new_hire:
            _rehire_pay(db, emp, ev)
    ev.employee_id = emp.id
    _apply_hire_details(db, ev, emp)
    hire_documents.queue(db, ev)          # sent before there was a person to file them under
    if emp.work_email:
        from routers.hr import adopt_pending_role
        adopt_pending_role(db, emp, ev.created_by, ev)
    # _finalize attaches the sealed PDF to the profile's Documents tab for the
    # envelope's employee - set here, before it does. No envelope = signed on paper.
    if req is not None:
        req.employee_id = emp.id
    ev.apply_note = note
    start = us_date(ev.effective_date)
    if ev.kind == "offer":
        title, body = (f"{ev.subject_name} Accepted the Offer",
                       f"{ev.subject_name} signed the offer letter and is now in People as onboarding"
                       + (f", starting {start}" if start else "") + ". Their hiring packet is on its way to them.")
    elif details.get("after_offer"):
        title, body = (f"{ev.subject_name} Signed the Hiring Packet",
                       f"{ev.subject_name} signed every onboarding document - their paperwork is complete.")
    else:
        title, body = (f"{ev.subject_name} Signed the Hiring Packet",
                       f"{ev.subject_name} signed every document and is now in People as onboarding"
                       + (f", starting {start}" if start else "") + ".")
    # ...and the company's HR contact (Neil, 12/09/2026: "how does HR find out
    # that this happened?" - the manager makes the offer, HR takes it from here).
    if rounds:
        # Last, and as Mark Hired By Hand does: nobody turns up to interview someone hired.
        from routers.hr_interviews import _cancel_round
        for iv in rounds:
            _cancel_round(db, iv, cand, ev.created_by or "", "Interview canceled - Hired")
        cand.interview_at = ""
    for to in {ev.created_by, (cand.created_by or "").lower(), (emp.manager_email or "").lower(),
               *hr_contacts(db, ev.entity_id)} - {""}:
        _notify(db, to, title, body, ev)


def _rehire_pay(db: Session, emp: NexusEmployee, ev: HrLifeEvent) -> None:
    """Someone coming back lands on their old record, which still carries the
    pay from last time: the offer they just signed replaces it from the start
    date, the old pay kept in the history. The same steps as a pay save
    (routers/hr.save_compensation)."""
    from routers import hr
    old = dict(emp.compensation or {})
    new = compensation_from_pay(ev.pay, ev.effective_date or "")
    history = list(old.get("history") or [])
    if any(str(old.get(k) or "") != str(new.get(k) or "") for k in ("base", "payBasis", "currency", "frequency")):
        history.insert(0, {"base": old.get("base", ""), "currency": old.get("currency", ""),
                           "payBasis": old.get("payBasis", ""), "effectiveDate": old.get("effectiveDate", ""),
                           "changedAt": _now(), "changedBy": ev.created_by or ""})
    emp.compensation = {**old, **new, "history": history}
    if emp.work_email:
        hr.ensure_rate_history(db, emp.work_email, by=ev.created_by or "")
        hr.sync_rate_from_comp(db, emp)
        db.flush()
        hr.append_rate_history(db, emp, ev.effective_date or "", by=ev.created_by or "")


def _flag_pay(db: Session, ev: HrLifeEvent, emp: NexusEmployee) -> list:
    """The signed pay that did not reach Pay & Benefits, as a flag on the card
    and a bell. Neither says an amount: both are read without the pay grant."""
    on_file = bool((emp.compensation or {}).get("base"))
    who = ev.subject_name
    if (ev.inputs or {}).get("after_offer") and on_file:
        # Their pay came with the offer. Only a packet reworded since says anything new.
        offer = db.query(HrLifeEvent).filter(HrLifeEvent.id == (ev.inputs or {}).get("offer_event_id")).first()
        said = lambda e: ((e.pay_values or {}).get("salary") or "", e.pay or {})   # noqa: E731
        if offer is None or said(offer) == said(ev):
            return []
        msg = "The pay in the signed hiring packet was changed after the offer - check it against Pay & Benefits."
        title, body = f"Check Pay for {who}", (f"The pay in {who}'s signed hiring packet is not what their offer said. "
                                               f"Check it against Pay & Benefits on their profile.")
    elif ev.pay_values and not ev.pay:
        msg = "The offer stated pay as text only - enter it on Pay & Benefits."
        title, body = f"Enter Pay for {who}", (f"{who}'s offer stated pay as text, so it was not recorded on "
                                               f"Pay & Benefits - enter it on their profile.")
    elif letter_pay_differs(ev):
        msg = ("The pay written in the signed letter is not the pay entered on the offer, so it was not recorded - "
               "enter it on Pay & Benefits.")
        title, body = f"Enter Pay for {who}", (f"The pay written in {who}'s signed letter is not the pay entered on the "
                                               f"offer, so it was not recorded. "
                                               + ("Correct it with Change Pay on their profile." if on_file
                                                  else "Enter it on Pay & Benefits on their profile."))
    else:
        return []
    _notify(db, ev.verified_by or ev.created_by, title, body, ev, priority=1)
    return [{"code": "pay_not_recorded", "message": msg}]


# Details Form answers that have a home on Personal Details. Only these reach
# People (Pranshu, Oct 16 2026: nationality and the rest stay on the packet
# and in the signed documents, never on the profile; the bank account goes to
# Pay & Benefits and, since Oct 21, PAN to Compliance - it prints on a
# contractor's invoices). Matched on the variable name or its label, first
# match wins.
_PROFILE_KEYS = {"dob": ("date_of_birth", "dob", "birth_date"), "gender": ("gender", "sex"),
                 "nationalId": ("national_id", "aadhaar_number", "aadhar_number", "aadhaar", "aadhaar_card_number",
                                "ssn", "social_security_number")}
# ...and the bank account, which goes to Pay & Benefits > Bank Accounts.
_BANK_KEYS = {"number": ("bank_account_number", "account_number"),
              "routingOrIfsc": ("ifsc_code", "ifsc", "routing_number", "bank_routing_number"),
              "bankName": ("bank_name",),
              "holder": ("account_holder_name", "bank_account_holder", "account_holder_name_as_per_bank_records"),
              "type": ("account_type", "type_of_account", "bank_account_type")}
# ...and PAN (India), which goes to Compliance (HR-guarded) - uppercased, only
# when it is in its printed form.
_PAN_KEYS = ("pan", "pan_number", "pan_card_number", "permanent_account_number", "pan_card")
_PAN_RE = re.compile(r"^[A-Z]{5}[0-9]{4}[A-Z]$")
_GENDERS = ("Male", "Female", "Other", "Prefer not to say")
# ...and city and ZIP / PIN - one thing, whatever the template calls it
# (Pranshu, 12/16/2026) - which complete the home address (Current Address).
_CITY_KEYS = ("city", "town")
_ZIP_KEYS = ("zip", "zip_code", "zipcode", "postal_code", "postcode", "pin", "pin_code", "pincode")


def _iso_day(v: str) -> str:
    """A birthday as the profile keeps it (YYYY-MM-DD) from that or a US
    MM/DD/YYYY - what a US hire types (12/16/2026: 04/12/1990 was dropped)."""
    v = str(v or "").strip()
    for fmt in ("%Y-%m-%d", "%m/%d/%Y"):
        try:
            return datetime.strptime(v, fmt).date().isoformat()
        except ValueError:
            continue
    return ""


def _add_to_address(personal: dict, parts: list) -> None:
    """City and ZIP onto the end of Current Address, unless it already says
    them. Never the profile's City / Postal Code: those are the WORK address
    kept in step with Microsoft 365."""
    line = str(personal.get("currentAddress") or "").strip()
    new = " ".join(p for p in (str(x or "").strip() for x in parts) if p and p.lower() not in line.lower())
    if new:
        personal["currentAddress"] = (f"{line}, {new}" if line else new)[:500]


def _slug(s) -> str:
    return re.sub(r"[^a-z0-9]+", "_", str(s or "").lower()).strip("_")


def _named(fields: list, answers: dict, skip: set) -> dict:
    """Answers by variable name and by label slug ("Date of Birth" matches
    whatever the variable is called), leaving out the keys in skip."""
    out = {k: str(v or "").strip() for k, v in answers.items() if k not in skip}
    for f in fields:
        if f["key"] not in skip:
            out.setdefault(_slug(f.get("label")), str(answers.get(f["key"]) or "").strip())
    return out


def _profile_from_answers(fields: list, answers: dict, personal: dict, bank: list, holder: str,
                          compliance: dict | None = None) -> None:
    """Fill Personal Details, Bank Accounts and Compliance (PAN) from the
    person's own answers. A Sensitive answer only goes where HR guards it (the
    bank account, Compliance), never onto Personal Details."""
    named = _named(fields, answers, {f["key"] for f in fields if f.get("sensitive")})
    for field, keys in _PROFILE_KEYS.items():
        v = next((named[k] for k in keys if named.get(k)), "")
        if not v:
            continue
        if field == "dob":
            v = _iso_day(v)
            if not v:
                continue                                   # the profile keeps a real date or nothing
        if field == "gender":
            v = next((g for g in _GENDERS if g.lower() == v.lower()), v)
        if field == "nationalId":
            # Kept sealed (Neil, 12/29/2026, person_secrets.py); the number
            # already on file keeps the form it has.
            import person_secrets
            personal[field] = person_secrets.keep_or_seal(personal.get(field), v[:120])
            continue
        personal[field] = v[:120]
    _add_to_address(personal, [next((named[k] for k in keys if named.get(k)), "") for keys in (_CITY_KEYS, _ZIP_KEYS)])
    named = _named(fields, answers, set())
    pan = next((named[k] for k in _PAN_KEYS if named.get(k)), "").upper().replace(" ", "")
    if compliance is not None and _PAN_RE.match(pan):
        compliance["pan"] = pan
    acc = {field: v[:120] for field, keys in _BANK_KEYS.items() if (v := next((named[k] for k in keys if named.get(k)), ""))}
    if not acc.get("number"):
        return                                             # no account number - nothing to file
    t = (acc.get("type") or "").lower()
    acc["type"] = next((x for x in ("savings", "current", "checking") if x in t), "checking")
    acc = {"holder": holder, "bankName": "", "routingOrIfsc": "", **acc}
    # The same account never twice; its number is sealed where it is kept
    # (Neil, 12/29/2026, person_secrets.py).
    import person_secrets
    person_secrets.bank_add(bank, acc)


_FILL_ID = re.compile(r"(?:^|-)fill\d+$")


def _typed_while_signing(db: Session, ev: HrLifeEvent) -> tuple:
    """(fields, answers) the person typed into the packet's own boxes while
    signing - its "While Signing" variables - read like Details Form answers,
    so the bank account, the birthday, the ZIP reach People too (Pranshu,
    12/16/2026: a California packet's bank boxes never reached Pay & Benefits).
    Keyed by the box's variable, else its label ("Bank Name" -> bank_name).
    The federal forms' boxes are not here - they have their own readers."""
    req = (db.query(HrSignRequest).filter(HrSignRequest.id == ev.sign_request_id).first()
           if ev.sign_request_id else None)
    if req is None:
        return [], {}
    boxes = [f for f in list(req.fields or []) + [g for d in (req.documents or []) if not d.get("formKind")
                                                   for g in (d.get("fields") or [])]
             if isinstance(f, dict) and f.get("type") == "text" and _FILL_ID.search(str(f.get("id") or ""))]
    fields, answers, by_role = [], {}, {}
    for f in boxes:
        role = f.get("role") or ""
        if role not in by_role:
            p = (db.query(HrSignParty).filter(HrSignParty.request_id == req.id, HrSignParty.role_key == role)
                 .order_by(HrSignParty.ordinal).first())
            by_role[role] = (p.field_values or {}) if p else {}
        value = _decrypted(by_role[role], str(f.get("id") or ""))
        key = str(f.get("token") or "") or _slug(f.get("label"))
        if value and key:
            fields.append({"key": key, "label": f.get("label") or key, "sensitive": bool(f.get("sensitive"))})
            answers[key] = value
    return fields, answers


def _apply_hire_details(db: Session, ev: HrLifeEvent, emp: NexusEmployee) -> None:
    """A packet built from Documents (Oct 14): the details collected for it land
    on People, its documents now belong to the employee, and anything that
    signed differently from what People holds is flagged - never silent."""
    if not (ev.documents or ev.intake or ev.pay_values):
        return
    from models import Document
    i = ev.intake or {}
    personal = dict(emp.personal or {})
    for key, field in (("address", "currentAddress"), ("permanent_address", "permanentAddress"),
                       ("preferred_name", "preferredName"), ("dob", "dob"), ("gender", "gender")):
        if str(i.get(key) or "").strip():
            personal[field] = str(i[key]).strip()
    if any(str(i.get(k) or "").strip() for k in ("emergency_name", "emergency_relationship", "emergency_phone")):
        personal["emergency"] = {**dict(personal.get("emergency") or {}),
                                 "name": str(i.get("emergency_name") or "").strip(),
                                 "relationship": str(i.get("emergency_relationship") or "").strip(),
                                 "phone": _phone(db, i.get("emergency_phone"), emp.company, emp.country)}
    # The packet's Details Form and what was typed while signing: date of
    # birth, gender and national ID reach Personal Details, city and ZIP the
    # Current Address, the bank account Pay & Benefits, PAN Compliance; every
    # other answer stays on the packet.
    import hr_packet_docs as hpd
    form = hpd.event_form(db, ev, hpd.event_setting(db, ev))
    bank = [dict(b) for b in (emp.bank or [])]
    compliance = dict(emp.compliance or {})
    typed_fields, typed = _typed_while_signing(db, ev)
    _profile_from_answers(hpd.form_fields(form) + typed_fields, {**hpd.event_answers(ev), **typed}, personal, bank,
                          ev.subject_name or "", compliance)
    emp.bank = bank
    emp.compliance = compliance
    personal.pop("packetDetails", None)                   # the old Hiring Details rows (Oct 14-16)
    emp.personal = personal
    if str(i.get("phone") or "").strip():
        emp.phone = _phone(db, i["phone"], emp.company, emp.country)
    ids = [d.get("documentId") for d in (ev.documents or []) if d.get("documentId")]
    if ids:
        db.query(Document).filter(Document.id.in_(ids)).update({"employee_id": emp.id}, synchronize_session=False)
    flags = [f for f in (ev.flags or []) if f.get("code") not in ("pay_not_recorded", "employee_code_mismatch")]
    flags += _flag_pay(db, ev, emp)
    printed = (ev.inputs or {}).get("employee_code") or ""
    if printed and (emp.employee_code or "") != printed:
        flags.append({"code": "employee_code_mismatch",
                      "message": f"Signed documents show {printed}; People has {emp.employee_code or 'no number'}."})
        _notify(db, ev.verified_by or ev.created_by, f"Employee Number Differs - {ev.subject_name}",
                f"The signed documents show {printed}, but People has {emp.employee_code or 'no number'}. "
                f"Decide whether to re-issue.", ev, priority=1)
    ev.flags = flags


def _apply_offer(db: Session, ev: HrLifeEvent, req: HrSignRequest) -> None:
    """The candidate signed the offer letter (its only signer): they are hired
    (the same path Mark Hired uses), and the hiring packet starts by itself. A packet
    that cannot start never undoes the hire - HR is told what to fix."""
    _apply_hire(db, ev, req)
    if not ev.employee_id:
        return                            # not hired (rejected meanwhile) - _apply_hire said why
    sp = db.begin_nested()
    try:
        packet, token = start_packet_after_offer(db, ev, ev.created_by)
        sp.commit()
    except Exception as e:   # noqa: BLE001 - the hire stands; HR starts the packet by hand
        sp.rollback()
        msg = str(e) if isinstance(e, PacketError) else f"{type(e).__name__}: {str(e)[:200]}"
        ev.flags = [f for f in (ev.flags or []) if f.get("code") != "packet_not_started"] + [
            {"code": "packet_not_started", "message": msg}]
        _stage_note(db, ev, f"Offer signed - the hiring packet did not start: {msg}")
        _notify(db, ev.created_by, f"Start the Hiring Packet - {ev.subject_name}",
                f"{ev.subject_name} signed the offer and is hired, but the hiring packet could not start: {msg} "
                f"Fix it, then click Start Hiring Packet on their card.", ev, priority=1)
        return
    if token:
        mail_intake_after_commit(db, packet, token)


_APPLY = {"hire": _apply_hire, "offer": _apply_offer}


def on_completed(db: Session, req: HrSignRequest) -> None:
    """Everyone signed: apply the change, then queue the Egnyte filing."""
    ev = _for(db, req)
    if not ev or ev.status == "completed":
        return
    _complete(db, ev, req)


def _complete(db: Session, ev: HrLifeEvent, req: Optional[HrSignRequest]) -> None:
    """The completion itself. `req` is None for a packet signed on paper
    (complete_on_paper) - the scan is the record, there is no envelope."""
    now = _now()
    prev_status = ev.status
    apply = _APPLY.get(ev.kind)
    if apply:
        apply(db, ev, req)
    ev.status = "completed"
    ev.completed_at = now
    if ev.kind != "separation":           # a separation is applied by its last day, not the signature
        ev.applied_at = now
    ev.updated_at = now
    ev.flags = [f for f in (ev.flags or []) if f.get("code") != APPLY_FAILED]
    ev.filing_status = "pending"
    ev.filing_next_at = now
    ev.filing_attempts = 0
    # The signed offer / packet ticks its checklist step and subtask now, not
    # when someone next opens the profile (Oct 23).
    eid = ev.employee_id
    if not eid and ev.candidate_id:
        cand = db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).first()
        eid = cand.employee_id if cand else ""
    # The federal forms the packet carried (Neil, 11/02/2026): the direct
    # deposit onto Pay & Benefits, the payroll bells - after the hire exists.
    if eid and req is not None and _form_entries(req):
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
        if emp is not None:
            federal_completed(db, req, emp)
    import hr_checklists
    hr_checklists.refresh_person(db, eid)
    workflows.emit(db, "life_event.completed", subject=ev, actor=ev.created_by or "",
                   changes={"status": (prev_status, "completed")}, extra={"kind": ev.kind, "employeeId": eid})


def retry_apply(db: Session, ev: HrLifeEvent) -> None:
    """HR's Retry after safe() recorded a failure: the envelope is sealed,
    the event is not - run the completion again, and this time let the
    error reach the screen. Commits."""
    req = (db.query(HrSignRequest).filter(HrSignRequest.id == ev.sign_request_id).first()
           if ev.sign_request_id else None)
    if not req or req.status != "completed":
        raise PacketError("Nothing to apply - the packet is not fully signed.", 409)
    if ev.status == "completed":
        raise PacketError("Already applied.", 409)
    on_completed(db, req)
    if ev.kind in CANDIDATE_KINDS and ev.employee_id and req.final_pdf_path:
        # What _finalize does for an envelope that already knows its employee:
        # the sealed packet on the profile's Documents tab. The first run
        # never got there, because the employee did not exist yet.
        from models import HrDocument
        req.employee_id = req.employee_id or ev.employee_id
        if not db.query(HrDocument).filter(HrDocument.employee_id == ev.employee_id,
                                           HrDocument.storage_path == req.final_pdf_path).first():
            db.add(HrDocument(id=str(uuid.uuid4()), employee_id=ev.employee_id, kind="contract",
                              file_name=f"{req.title}.pdf", storage_path=req.final_pdf_path,
                              size_bytes=0, uploaded_by="e-sign", created_at=req.completed_at or _now()))
    db.commit()


PAPER_PREFIX = "paper/"     # storage paths of hiring packets signed on paper (routers/hr.py locks them to Pay & Benefits)


def complete_on_paper(db: Session, ev: HrLifeEvent, blob: bytes, filename: str, by: str) -> None:
    """Signed On Paper (Pranshu, 11/05/2026): a hire done face to face - the
    person filled in and signed the hiring packet on paper and HR uploads the
    scan. It completes the packet the way a signed envelope does (hired, in
    People, checklist ticked, filed in Egnyte); the scan is the record. Only
    before anything went out for signature - a packet already out has Upload
    Signed Copy (in person) or Void. The caller holds the row lock; commits."""
    import hashlib
    from models import Document, HrDocument
    from routers import esign
    import services.sign_uploads as sign_uploads
    if ev.kind != "hire" or ev.status not in ("intake", "review"):
        raise PacketError(f"This packet is {ev.status.replace('_', ' ')} - only a hiring packet not yet sent "
                          "for signature can be marked signed on paper.", 409)
    cand = db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).first() if ev.candidate_id else None
    if cand is not None and cand.stage == "rejected":
        raise PacketError("They are Rejected - reopen them first if the hire stands.", 409)
    clean, ctype = sign_uploads.check(filename or "signed.pdf", blob)
    path = f"{PAPER_PREFIX}{ev.id}/{uuid.uuid4()}-{clean}"
    if not esign._storage_put(esign._DOC_BUCKET, path, blob, ctype).is_success:
        raise PacketError("We couldn't store that file. Please try again in a moment.", 502)
    ev.inputs = {**(ev.inputs or {}), "paper_path": path, "paper_name": clean, "paper_by": by,
                 "paper_sha256": hashlib.sha256(blob).hexdigest()}   # reassigned, never mutated (JSON column)
    # The unsigned drafts are not the record - the scan is (as void_open does).
    ids = [d.get("documentId") for d in (ev.documents or []) if d.get("documentId")]
    if ids:
        db.query(Document).filter(Document.id.in_(ids)).update(
            {"status": "archived", "archived_at": _now()}, synchronize_session=False)
    _complete(db, ev, None)
    note = f"Hiring packet signed on paper - scan uploaded by {person_name(db, by) or by}"
    ev.apply_note = f"{ev.apply_note}; {note}" if ev.apply_note else note
    _stage_note(db, ev, note, by=by)
    if ev.employee_id:
        ext = clean.rsplit(".", 1)[-1] if "." in clean else "pdf"
        db.add(HrDocument(id=str(uuid.uuid4()), employee_id=ev.employee_id, kind="contract",
                          file_name=f"{event_title(ev) or 'Hiring Packet'} (signed on paper).{ext}",
                          storage_path=path, size_bytes=len(blob), uploaded_by=by, created_at=_now()))
    db.commit()


# ── Promotion / role change (Neil, Oct 8: 27:13 - 35:20) ─────────────────────
# "What are HR's actions? After an employee is in, they're either moving up,
# they're changing a role, or they're leaving." A promotion sends a letter -
# role X -> Y, the new responsibilities, the new pay - the EMPLOYEE signs, then
# the MANAGER, and it is filed where the employee can see it. HR enters the new
# pay and the effective date, which can be in the past ("I actually started it
# at the start of last month"); a past date that reaches into timesheets
# already signed is FLAGGED for HR, not silently repriced (Pranshu, Oct 8).
# The role (and so the access) changes when the letter is fully signed; the
# pay is dated from the effective date in the pay history.

# Neil, 12/15/2026: "Same role, change in pay" (someone going half time has
# their pay halved) - "if there is no document, it doesn't happen". A pay
# change keeps the role and title; only the pay moves, through the same letter.
CHANGE_TYPES = {"promotion": "Promotion", "role_change": "Role Change", "pay_change": "Pay Change"}


def change_line(d: dict) -> str:
    """{{change_line}}: the change in one sentence, so ONE letter template
    serves a promotion, a role change and a pay change (Neil, 12/15/2026)."""
    old, new = d.get("old_title") or d.get("old_role_name") or "", d.get("job_title") or ""
    kind = d.get("change_type") or "promotion"
    if kind == "pay_change":
        return f"Your role as {new} stays the same." if new else "Your role stays the same."
    if kind == "promotion":
        return f"You have been promoted from {old} to {new}." if old and old != new else f"You have been promoted to {new}."
    return f"Your role changes from {old} to {new}." if old and old != new else f"Your role is now {new}."


def _load_employee(db: Session, eid: str, scope, lock: bool = False) -> NexusEmployee:
    q = db.query(NexusEmployee).filter(NexusEmployee.id == eid)
    emp = q.with_for_update().first() if lock else q.first()
    if not emp or (scope is not None and (emp.company or "") not in scope):
        raise PacketError("Employee not found", 404)
    return emp


def current_job_role(db: Session, email: str):
    from models import NexusGroup, NexusGroupMember
    if not email:
        return None
    return (db.query(NexusGroup)
            .join(NexusGroupMember, NexusGroupMember.group_id == NexusGroup.id)
            .filter(NexusGroupMember.email == email.lower(), NexusGroup.is_job_role == 1)
            .first())


def signed_periods_from(db: Session, email: str, effective: str) -> list:
    """Timesheet periods ending on/after `effective` that someone has already
    signed or HR has finalized - repricing them silently would change pay
    people agreed to, so they are flagged for HR instead."""
    from models import TimeApproval
    if not email or not effective:
        return []
    rows = (db.query(TimeApproval)
            .filter(TimeApproval.employee_email == email.lower(), TimeApproval.revoked == 0,
                    TimeApproval.kind.in_(("final", "employee_sign", "manager")),
                    TimeApproval.period_end >= effective)
            .all())
    periods = sorted({(r.period_start, r.period_end) for r in rows})
    return [{"start": a, "end": b, "label": f"{us_date(a)} - {us_date(b)}"} for a, b in periods]


def _promotion_jd(db: Session, role) -> dict:
    """The new role's own job description, frozen into a promotion (Pranshu,
    12/07/2026: "whatever job description is set for that role"): its file,
    else its template in Documents, else its typed duties - printed after the
    letter, as on an offer. A role with none of those carries the job
    description it gives with an offer - the first document of Shared Roles >
    Documents > The Offer (Pranshu, 12/16/2026: Area Manager II keeps its Job
    Description there and a promotion went out without it). A role with
    nothing, or whose template was archived, still promotes - the letter goes alone."""
    import hr_packet_docs as hpd
    from models import DocTemplate

    def live(t):
        return bool(t) and db.query(DocTemplate.id).filter(DocTemplate.id == t, DocTemplate.status == "active").first()

    jd = role_paperwork(role)
    tid = jd["role_jd_template"] if live(jd["role_jd_template"]) else ""
    if not (jd["role_jd_file"] or tid or jd["role_description"]):
        # shortcut: only the FIRST offer document follows a promotion (the rest - an
        # NDA... - are hiring paperwork); revisit if a role lists several to re-sign.
        tid = next((t for t in hpd.offer_order(jd) if t != "jd" and live(t)), "")
    return {"role_jd_file": jd["role_jd_file"], "jd_template_id": tid, "role_description": jd["role_description"]}


def promotion_jd_kind(d: dict) -> str:
    """Which job description follows a promotion letter: file, template, duties, or '' (none)."""
    if d.get("change_type") != "promotion":
        return ""
    if (d.get("role_jd_file") or {}).get("path"):
        return "file"
    return "template" if d.get("jd_template_id") else ("duties" if d.get("role_description") else "")


def _promotion_details(db: Session, user: dict, emp: NexusEmployee, inputs: dict) -> dict:
    from models import NexusGroup
    from fastapi import HTTPException
    from routers.jobroles import check_can_assign
    change = (inputs.get("change_type") or "promotion").strip()
    if change not in CHANGE_TYPES:
        raise PacketError("Pick Promotion, Role Change or Pay Change.")
    # Acting as somebody is no way to raise yourself (01/01/2027, as role_change.py).
    if user.get("real_email") and (emp.work_email or "").strip().lower() == str(user["real_email"]).strip().lower():
        raise PacketError("Someone else in HR, or a Super Administrator, changes your own role or pay.", 403)
    cur = current_job_role(db, emp.work_email)
    if change == "pay_change":
        jr = cur                                    # the role stays - nothing to assign
    else:
        role_id = (inputs.get("role_id") or "").strip()
        jr = (db.query(NexusGroup).filter(NexusGroup.id == role_id, NexusGroup.is_job_role == 1).first()
              if role_id else None)
        if not jr:
            raise PacketError("Pick the new role.")
        try:
            check_can_assign(db, user, jr, emp.work_email, hr_path=True)
        except HTTPException as e:
            raise PacketError(str(e.detail), e.status_code)
    eff = (inputs.get("effective_date") or "").strip()[:10]
    try:
        datetime.strptime(eff, "%Y-%m-%d")
    except ValueError:
        raise PacketError("Enter the date the change takes effect.")
    # No role moves up or down without the why (Neil, Oct 22) - role_history shows it.
    reason = (inputs.get("reason") or "").strip()[:1000]
    if not reason:
        raise PacketError("Add the reason - it is kept in their role history.")
    old_title = emp.job_title or (cur.name if cur else "")
    same = change == "pay_change"                   # role, title and team stay as they are
    return {
        **(_promotion_jd(db, jr) if change == "promotion" else {}),
        "change_type": change, "role_id": jr.id if jr else "", "role_name": jr.name if jr else "",
        "department": (emp.department or "") if same else (jr.department or emp.department or ""),
        "job_title": old_title if same else (inputs.get("job_title") or jr.name).strip(),
        "old_role_id": cur.id if cur else "", "old_role_name": cur.name if cur else "",
        "old_title": old_title,
        "effective_date": eff,
        # The form no longer asks (Neil, 12/10/2026: it comes from the new job
        # description) - a template that still prints it gets the role's duties.
        # A pay change keeps the role - its current duties, if a letter prints them.
        "responsibilities": ((inputs.get("responsibilities") or "").strip()
                             or (getattr(jr, "job_description", "") or getattr(jr, "description", "") or "").strip())[:4000],
        "reason": reason,
        "salary_text": (inputs.get("salary_text") or "").strip(),
        "merge": {k: str(v).strip() for k, v in (inputs.get("merge") or {}).items()
                  if re.fullmatch(r"[a-z0-9_]+", str(k)) and str(v).strip()},
    }


def _same_pay(new: dict, now: dict) -> bool:
    """A clean_pay block that is exactly the pay on file (amount, basis, frequency, currency)."""
    try:
        old = clean_pay(now)
    except ValueError:
        return False
    return bool(old) and old == new


def _pay_words(old: dict, new: Optional[dict], text: str = "") -> dict:
    """{previous_salary, pay_increase, pay_change_line} for the letter, worked
    out from the pay before and the new pay - HR types only the new pay (Neil,
    12/10/2026: "Increase By" invited the raise typed in as the new pay).
    pay_change_line says a cut as plainly as a raise (Neil, 12/15/2026).
    Pay data: merged only where pay may print (event_pay, the pay preview)."""
    from hr_life_email import _money, pay_change
    change = pay_change(old or {}, new) if new else None
    out = {}
    if change and change["previous"]:
        out["previous_salary"] = change["previous"]
    if change and change["delta"]:
        out["pay_increase"] = (f'{_money(change["delta"], change["currency"], cents=change["unit"] == "per hour")} '
                               f'{change["unit"]}').strip()
    if change and change["previous"] and change["previous"] != change["new"]:
        out["pay_change_line"] = f'Your pay changes from {change["previous"]} to {change["new"]}.'
    elif change or text:
        out["pay_change_line"] = f'Your pay is {change["new"] if change else text}.'
    else:
        out["pay_change_line"] = "Your pay does not change."
    return out


def plan_promotion(db: Session, user: dict, eid: str, inputs: dict, pay: Optional[dict], scope,
                   lock: bool = False) -> dict:
    emp = _load_employee(db, eid, scope, lock=lock)
    if emp.status not in ("active", "onboarding"):
        raise PacketError(f"{emp.first_name} is {emp.status} - only current employees can be promoted.", 409)
    if not (emp.work_email or "").strip():
        raise PacketError("They need a work email first - the letter is signed in Nexus.", 409)
    details = _promotion_details(db, user, emp, inputs or {})
    try:
        clean = clean_pay(pay)
    except ValueError as e:
        raise PacketError(str(e))
    from own_pay import OWN_PAY, own_pay_locked
    if clean and own_pay_locked(db, user, emp.work_email, min_level=5, module_id="hr_comp"):
        raise PacketError(OWN_PAY, 403)   # nobody raises their own pay (Oct 20)
    if details["change_type"] == "pay_change":
        if not clean:      # it must reach payroll, not only the letter (entering pay needs Pay & Benefits)
            raise PacketError("Enter the new pay.")
        if _same_pay(clean, emp.compensation or {}):
            raise PacketError("That is their pay now - enter the new pay.")
    elif details["role_id"] == details["old_role_id"] and not clean and details["job_title"] == details["old_title"]:
        raise PacketError("Nothing changes - pick a new role, title or pay.")
    entity = db.query(HrEntity).filter(HrEntity.id == emp.company).first()
    company = entity.name if entity else "this company"
    setting = resolve_setting(db, emp.company or "", "promotion", worker_type_of(emp.employment_type),
                              details["role_id"] or role_id_for_employee(db, emp))
    if not setting:
        raise PacketError(f"No promotion letter is set up for {company} yet - add one under "
                          f"Settings > Hiring > Hiring Documents.", 409)
    if is_documents(setting):
        # Built from Documents (Oct 14): previewed here, started, verified, sent.
        import hr_checklists as hc
        import hr_packet_docs as hpd
        name = (emp.display_name or f"{emp.first_name} {emp.last_name}").strip()
        details["manager_email"] = (emp.manager_email or "").strip().lower()
        ctx = {"entity": entity, "owners": hc.role_owners(db, emp.company or ""),
               "sender": user["email"].lower(), "subject_email": emp.work_email.lower(),
               "subject_emails": [emp.work_email, emp.personal_email], "subject_name": name,
               "subject_kind": "internal", "manager_email": details["manager_email"]}
        dp = hpd.plan(db, setting, ctx=ctx, overrides={**hpd.event_values(db, "promotion", details),
                                                        **_pay_words(emp.compensation, clean, details["salary_text"])}, pay=clean,
                      can_see_pay=bool(clean), employee_id=emp.id, entity_id=emp.company or "",
                      extra_template_ids=hpd.template_ids_for(setting, details, "promotion"))
        return {"employee": emp, "details": details, "pay": clean, "setting": setting, "template": None,
                "docplan": dp, "merge": {}, "unresolved": [], "parties": [], "subjectName": name,
                "title": f"{CHANGE_TYPES[details['change_type']]} Letter - {name}", "company": company,
                "subfolder": (setting.egnyte_subfolder or "").strip() or DEFAULT_SUBFOLDERS["promotion"],
                "flags": signed_periods_from(db, emp.work_email, details["effective_date"]) if clean else []}
    problems = setting_problems(db, setting)
    if problems:
        raise PacketError(f"The {company} promotion letter needs fixing: {problems[0]}", 409)
    tpl = db.query(HrSignTemplate).filter(HrSignTemplate.id == setting.template_id).first()
    roles = [r["key"] for r in template_roles(tpl)]
    manager = None
    if "manager" in roles:
        mgr_email = (emp.manager_email or "").strip().lower()
        if not mgr_email or mgr_email == emp.work_email.lower():
            raise PacketError(f"Set {emp.first_name}'s manager first - the manager signs the letter after them.", 409)
        manager = {"name": person_name(db, mgr_email), "email": mgr_email}
    name = (emp.display_name or f"{emp.first_name} {emp.last_name}").strip()
    merge = {
        "change_type": CHANGE_TYPES[details["change_type"]].lower(),
        "old_title": details["old_title"], "new_title": details["job_title"], "job_title": details["job_title"],
        "old_role": details["old_role_name"] or details["old_title"], "new_role": details["role_name"],
        "department": details["department"], "effective_date": us_long_date(details["effective_date"]),
        "responsibilities": details["responsibilities"], "change_line": change_line(details),
    }
    if manager:
        merge["manager"] = manager["name"]
    salary = details["salary_text"] or pay_text(clean)
    if salary:
        merge["salary"] = salary
    merge.update(_pay_words(emp.compensation, clean, details["salary_text"]))
    merge.update(details["merge"])
    from routers.esign import resolve_template
    _snap, unresolved = resolve_template(db, tpl, employee_id=emp.id, entity_id=emp.company or "", overrides=merge)
    sender = {"name": person_name(db, user["email"]), "email": user["email"].lower()}
    parties = _parties_for(tpl, setting.subject_role or "employee", name, emp.work_email.lower(),
                           "internal", sender, manager=manager)
    return {"employee": emp, "details": details, "pay": clean, "setting": setting, "template": tpl,
            "merge": merge, "unresolved": unresolved, "parties": parties, "subjectName": name,
            "title": f"{CHANGE_TYPES[details['change_type']]} Letter - {name}", "company": company,
            "subfolder": (setting.egnyte_subfolder or "").strip() or DEFAULT_SUBFOLDERS["promotion"],
            "flags": signed_periods_from(db, emp.work_email, details["effective_date"]) if clean else []}


def promotion_preview_out(plan: dict) -> dict:
    tpl, d = plan["template"], plan["details"]
    if plan.get("docplan") is not None:
        dp = plan["docplan"]
        return {"engine": "documents", "title": plan["title"], "company": plan["company"],
                "packetName": plan["setting"].name or "", "documents": [x["name"] for x in dp["documents"]],
                "documentDetails": dp["documents"], "recipients": dp["recipients"], "verifier": dp["verifier"],
                "problems": dp["problems"], "printsPay": dp["printsPay"],
                "unresolved": sorted({t for x in dp["documents"] for t in x["unresolved"]}),
                "entityId": plan["employee"].company or "", "egnyteSubfolder": plan["subfolder"],
                "effectiveDate": d["effective_date"], "fromTitle": d["old_title"], "toTitle": d["job_title"],
                "fromRole": d["old_role_name"], "toRole": d["role_name"], "signedPeriods": plan["flags"],
                "jobDescription": promotion_jd_kind(d)}
    return {
        "title": plan["title"], "company": plan["company"], "templateName": tpl.name, "templateId": tpl.id,
        "entityId": plan["employee"].company or "",
        "documents": ([tpl.name] if tpl.body else []) + [a.get("name", "document.pdf") for a in (tpl.attachments or []) if a.get("path")],
        "recipients": [{"order": p.ordinal, "role": p.role_key, "name": p.name, "email": p.email,
                        "who": "employee" if p.email == plan["employee"].work_email.lower()
                        else ("you" if p.role_key not in ("manager",) else "manager")} for p in plan["parties"]],
        "unresolved": plan["unresolved"], "emailMessage": plan["setting"].email_message or "",
        "egnyteSubfolder": plan["subfolder"], "effectiveDate": d["effective_date"],
        "fromTitle": d["old_title"], "toTitle": d["job_title"], "fromRole": d["old_role_name"], "toRole": d["role_name"],
        "salaryText": plan["merge"].get("salary", ""), "payInLetter": pay_in_letter(tpl),
        "signedPeriods": plan["flags"],
    }


def send_promotion(db: Session, user: dict, eid: str, inputs: dict, pay: Optional[dict], scope, *,
                   excluded_ack: bool, ip: str = "", user_agent: str = "") -> HrLifeEvent:
    plan = plan_promotion(db, user, eid, inputs, pay, scope, lock=True)
    emp = plan["employee"]
    if plan.get("docplan") is not None:
        raise PacketError("This letter is built from Documents - it is sent once HR has verified it.", 409)
    if plan["unresolved"]:
        raise PacketError("Fill in: " + ", ".join(plan["unresolved"]) + ".")
    busy = (db.query(HrLifeEvent).filter(HrLifeEvent.employee_id == emp.id, HrLifeEvent.kind == "promotion",
                                         HrLifeEvent.status.in_(OPEN)).first())
    if busy:
        raise PacketError("A promotion letter is already out for them - void it first to send a new one.", 409)
    now = _now()
    ev = HrLifeEvent(id=str(uuid.uuid4()), kind="promotion", status="awaiting_sender",
                     entity_id=emp.company or "", employee_id=emp.id, subject_name=plan["subjectName"],
                     subject_email=emp.work_email.lower(), setting_id=plan["setting"].id,
                     template_id=plan["template"].id,
                     # The pay before the change rides with the new pay (both
                     # hr_comp-only) so the letter's email can say what it went
                     # up by - "pay increased by" (Pranshu, Oct 8).
                     inputs=dict(plan["details"]) | ({"old_pay": {k: (emp.compensation or {}).get(k)
                                                                   for k in ("base", "payBasis", "frequency", "currency")}}
                                                     if plan["pay"] and (emp.compensation or {}).get("base") else {}),
                     pay=plan["pay"],
                     effective_date=plan["details"]["effective_date"],
                     flags=[{"code": "signed_timesheets", "periods": plan["flags"]}] if plan["flags"] else [],
                     created_by=user["email"].lower(), created_at=now, updated_at=now)
    db.add(ev)
    first = plan["parties"][0] if plan["parties"] else None
    sender_first = bool(first and first.email == user["email"].lower() and first.email != ev.subject_email)
    from fastapi import HTTPException
    from routers.esign import envelope_from_template
    try:
        out = envelope_from_template(
            db, user, plan["template"], parties=plan["parties"], title=plan["title"],
            employee_id=emp.id, entity_id=emp.company or "", merge=plan["merge"],
            message=plan["setting"].email_message or "", ip=ip, user_agent=user_agent,
            excluded_ack=excluded_ack, link_kind="life_event", link_id=ev.id,
            sender_signs_first=sender_first,
            prints_pay=pay_in_letter(plan["template"]) or bool(plan["pay"])
            or bool(plan["details"].get("salary_text")))
    except HTTPException as e:
        raise PacketError(str(e.detail), e.status_code)
    ev.sign_request_id = out["id"]
    if not sender_first:
        ev.status = "sent"
    db.commit()
    return ev


def start_promotion(db: Session, user: dict, eid: str, inputs: dict, pay: Optional[dict],
                    pay_values: Optional[dict], scope) -> HrLifeEvent:
    """Promote / change role with a letter built from Documents (Oct 14): the
    letter is generated at once and the verifier asked to check it. Commits."""
    ev, p = _build_promotion(db, user, eid, inputs, pay, pay_values, scope)
    _ask_verifier(db, ev, p)
    db.commit()
    return ev


def preview_promotion_letter(db: Session, user: dict, eid: str, inputs: dict, pay: Optional[dict],
                             pay_values: Optional[dict], scope) -> tuple:
    """The finished letter before anything is started (Charmi, 12/23/2026, as
    the offer does): built and rolled back - nothing kept, nobody told.
    It prints only the pay the caller entered. (pdf, unfilled names)."""
    try:
        ev, _p = _build_promotion(db, user, eid, inputs, pay, pay_values, scope)
        return _render_draft(db, ev, can_see_pay=True)
    finally:
        db.rollback()


def _build_promotion(db: Session, user: dict, eid: str, inputs: dict, pay: Optional[dict],
                     pay_values: Optional[dict], scope) -> tuple:
    """(event, plan) with the letter generated. Not committed."""
    import hr_packet_docs as hpd
    plan = plan_promotion(db, user, eid, inputs, pay, scope, lock=True)
    emp, setting = plan["employee"], plan["setting"]
    if plan.get("docplan") is None:
        raise PacketError("This company's promotion letter is an uploaded PDF - use Send For Signature.", 409)
    busy = (db.query(HrLifeEvent).filter(HrLifeEvent.employee_id == emp.id, HrLifeEvent.kind == "promotion",
                                         HrLifeEvent.status.in_(OPEN)).first())
    if busy:
        raise PacketError("A promotion letter is already open for them - void it first.", 409)
    d = dict(plan["details"])
    extra = d.pop("merge", {}) or {}
    now = _now()
    old = ({"old_pay": {k: (emp.compensation or {}).get(k) for k in ("base", "payBasis", "frequency", "currency")}}
           if plan["pay"] and (emp.compensation or {}).get("base") else {})
    ev = HrLifeEvent(id=str(uuid.uuid4()), kind="promotion", status="review", entity_id=emp.company or "",
                     employee_id=emp.id, subject_name=plan["subjectName"], subject_email=emp.work_email.lower(),
                     setting_id=setting.id, template_id="",
                     inputs={**d, **old, "extra": extra, "verifier_role": setting.verify_role or "hr", "engine": "documents",
                             "extra_docs": []},
                     pay=plan["pay"], pay_values=clean_pay_values(db, setting, pay_values),
                     effective_date=d["effective_date"], documents=[],
                     flags=[{"code": "signed_timesheets", "periods": plan["flags"]}] if plan["flags"] else [],
                     created_by=user["email"].lower(), created_at=now, updated_at=now)
    db.add(ev)
    db.flush()
    p = hpd.event_plan(db, ev, setting, sender=user["email"], can_see_pay=True)
    hpd.sync_documents(db, ev, setting, p, user["email"].lower())
    return ev, p


def _apply_promotion(db: Session, ev: HrLifeEvent, req: HrSignRequest) -> None:
    """Fully signed: the new role (and with it the access and tier), the title,
    and the new pay dated from the effective date. Signed timesheets on/after
    that date are flagged for HR. Everyone who needs to know is told."""
    from models import NexusGroup
    from routers.jobroles import apply_job_role
    from routers import hr as hr_router
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).with_for_update().first()
    d = ev.inputs or {}
    if not emp or not emp.work_email:
        ev.apply_note = "The employee record is gone - nothing was changed."
        return
    pay_only = d.get("change_type") == "pay_change"    # the role, title and team stay (Neil, 12/15/2026)
    jr = db.query(NexusGroup).filter(NexusGroup.id == d.get("role_id"), NexusGroup.is_job_role == 1).first()
    if pay_only:
        pass
    elif not jr:
        ev.apply_note = "The new role was deleted before the letter was signed - role not changed."
    else:
        apply_job_role(db, jr, emp.work_email.lower(), ev.created_by)
    if d.get("job_title") and not pay_only:
        emp.job_title = d["job_title"]
    if d.get("department") and not pay_only:
        emp.department = d["department"]
    eff = ev.effective_date or ""
    if ev.pay:
        current = dict(emp.compensation or {})
        history = list(current.get("history") or [])
        if str(current.get("base") or ""):
            history.insert(0, {"base": current.get("base", ""), "currency": current.get("currency", ""),
                               "payBasis": current.get("payBasis", ""), "effectiveDate": current.get("effectiveDate", ""),
                               "changedAt": _now(), "changedBy": ev.created_by})
        comp = compensation_from_pay(ev.pay, eff)
        comp["history"] = history
        emp.compensation = comp
        hr_router.ensure_rate_history(db, emp.work_email, by=ev.created_by)
        hr_router.sync_rate_from_comp(db, emp)
        db.flush()
        hr_router.append_rate_history(db, emp, eff, by=ev.created_by)
    emp.updated_at = _now()
    periods = signed_periods_from(db, emp.work_email, eff) if ev.pay else []
    ev.flags = [{"code": "signed_timesheets", "periods": periods}] if periods else []
    title = CHANGE_TYPES.get(d.get("change_type"), "Role Change")
    what = ("new pay" if pay_only else f"{d.get('old_title') or '-'} -> {d.get('job_title')}")
    ev.apply_note = (f"{title}: {what} from {us_date(eff)}"
                     + ("; new pay recorded" if ev.pay and not pay_only else ""))
    import hr_access
    hr_contacts = set(hr_access.hr_contacts(db, emp.company or ""))   # one email or a comma list
    body = (f"{ev.subject_name}: {what}, effective {us_date(eff)}."
            + (" The new pay is on Pay & Benefits from that date." if ev.pay else ""))
    for to in {ev.created_by, (emp.manager_email or "").lower(), *hr_contacts} - {"", emp.work_email.lower()}:
        _notify(db, to, f"{title} Signed - {ev.subject_name}", body, ev)
    if not pay_only:
        # The Promotion checklist (Neil, Oct 19), with the new role's own steps.
        import hr_checklists
        try:
            if not hr_checklists.open_checklist(db, emp.id, "promotion"):
                hr_checklists.start(db, emp, "promotion", anchor_date=eff, by=ev.created_by,
                                    role_id=jr.id if jr else "")
        except ValueError as e:
            print(f"[life-events] promotion checklist not started for {emp.id}: {e}")
    _notify(db, emp.work_email.lower(), f"Your {title} Is Official",
            (f"Your new pay takes effect {us_date(eff)}." if pay_only
             else f"Your new role, {d.get('job_title')}, takes effect {us_date(eff)}.")
            + " The signed letter is in My HR > My Documents.", ev)
    if periods:
        labels = ", ".join(p["label"] for p in periods)
        for to in {ev.created_by, *hr_contacts} - {""}:
            from routers.hr import _hr_notify
            _hr_notify(db, to, f"Review Signed Time Sheets - {ev.subject_name}",
                       f"The new pay starts {us_date(eff)}, inside time sheets already signed or finalized "
                       f"({labels}). They were NOT repriced - review and adjust them if needed.",
                       ref_id=ev.id, requested_by="nexus-sign", action={"view": "hr", "sub": "hr-time"}, priority=1)


_APPLY["promotion"] = _apply_promotion


# ── Offboarding (Neil, Oct 8: 28:19 - 30:04) ─────────────────────────────────
# "There needs to be an option for each employee to do an off-boarding ... it
# should very clearly say what company are they with, what is the off-boarding
# package ... process through Nexus Sign". The LAST DAY decides two things:
#   - where the paperwork goes: "If the last day is immediate ... the
#     termination paperwork needs to be sent to their personal e-mail. If they
#     still have an active e-mail, it needs to go to their company e-mail."
#   - when they become Left: today or earlier = now; a future last day = Nexus
#     switches them on that day by itself (Pranshu, Oct 8).
# The status change is the SAME one People's status pill runs
# (hr.apply_status_change): items returned, tasks handed over, M365 blocked,
# sessions ended. The paperwork is optional (a company may not have a
# separation package yet); the offboarding itself never waits on a signature.

# The reason list and its words live in hr_checklist_seed (Voluntary
# Resignation / Job Abandonment since Charmi, Oct 20 2026); stored keys never
# change, so a package sent before the rename still reads with the new label.
SEPARATION_TYPES = dict(hr_checklist_seed.EXIT_TYPE_LABELS)


def expires_after_start(start: str, expires: str) -> bool:
    """An offer expires on or before the start date - except a start date that
    has already passed (hired on paper; Neil, 12/16/2026: "You need to be able
    to go backwards"), where only "today or later" holds."""
    return expires > start and start >= _today()


def _today() -> str:
    """Today where the company works (BUSINESS_TZ), as YYYY-MM-DD."""
    return datetime.now(ZoneInfo(BUSINESS_TZ)).strftime("%Y-%m-%d")


def _iso_or_blank(v) -> str:
    day = str(v or "").strip()[:10]
    if day:
        try:
            datetime.strptime(day, "%Y-%m-%d")
        except ValueError:
            raise PacketError("Enter the date they gave notice.")
    return day


def _alert_payroll(db: Session, emp: NexusEmployee, last_day: str) -> None:
    """California final pay (ca_vacation_flow.py). Never stops an offboarding."""
    try:
        import ca_vacation_flow
        with db.begin_nested():
            ca_vacation_flow.alert_payroll(db, emp, last_day)
    except Exception as e:   # noqa: BLE001 - the exit goes on, the statement still shows it
        print(f"[life-events] payroll not told about {emp.id}'s final pay: {type(e).__name__}: {e}")


def _separation_details(inputs: dict) -> dict:
    last = (inputs.get("last_day") or "").strip()[:10]
    try:
        datetime.strptime(last, "%Y-%m-%d")
    except ValueError:
        raise PacketError("Enter their last day.")
    kind = (inputs.get("exit_type") or "").strip()
    if kind not in SEPARATION_TYPES:
        raise PacketError("Pick why they are leaving.")
    off = inputs.get("offboarding") or {}
    action = (off.get("mailboxAction") or "remove").strip()
    if action not in ("remove", "share"):
        raise PacketError("Pick what happens to their mailbox.")
    return {
        "last_day": last, "exit_type": kind, "reason": (inputs.get("reason") or "").strip()[:1000],
        "immediate": last <= _today(),
        # When they said they were leaving: California's final pay date turns on it (ca_vacation_flow.final_due).
        "notice_on": _iso_or_blank(inputs.get("notice_on")),
        "send_package": bool(inputs.get("send_package", True)),
        "start_checklist": bool(inputs.get("start_checklist", True)),
        "offboarding": {
            "mailboxAction": action,
            "delegateTo": [e.strip().lower() for e in (off.get("delegateTo") or []) if e and e.strip()],
            "exportRequested": bool(off.get("exportRequested")),
            "freeUpLicense": action == "remove",
            # The license goes once IT has converted the mailbox (hr.finish_shared_mailbox).
            "releaseWhenShared": action == "share",
            "handoverTo": (off.get("handoverTo") or "").strip().lower(),
            "handoverIncludeCompleted": bool(off.get("handoverIncludeCompleted")),
            # Who their direct reports report to from the day they leave
            # (Neil, 11/14/2026) - required when they have any.
            "reportsTo": (off.get("reportsTo") or "").strip().lower(),
        },
        "merge": {k: str(v).strip() for k, v in (inputs.get("merge") or {}).items()
                  if re.fullmatch(r"[a-z0-9_]+", str(k)) and str(v).strip()},
    }


def direct_reports(db: Session, emp: NexusEmployee) -> list:
    """Who reports to them now (Reports To = them), and whom they cover as
    the Backup Manager set on the profile - working people only. [{id,
    email, name, jobTitle, kind: 'manager' | 'backup'}], managers first."""
    em = (emp.work_email or "").strip().lower()
    if not em:
        return []
    rows = (db.query(NexusEmployee)
            .filter(or_(func.lower(NexusEmployee.manager_email) == em,
                        func.lower(NexusEmployee.backup_manager_email) == em),
                    NexusEmployee.id != emp.id, NexusEmployee.status != "offboarded").all())
    out = []
    for r in rows:
        kind = "manager" if (r.manager_email or "").strip().lower() == em else "backup"
        out.append({"id": r.id, "email": (r.work_email or "").lower(), "kind": kind, "jobTitle": r.job_title or "",
                    "name": (r.display_name or f"{r.first_name or ''} {r.last_name or ''}").strip() or r.work_email})
    out.sort(key=lambda x: (x["kind"] != "manager", x["name"].lower()))
    return out


def _works_here(db: Session, email: str, leaving: NexusEmployee, *, internal: bool = False,
                active: bool = False) -> bool:
    """Is `email` someone on the People list who is staying - a live row that
    is not Left and is not the leaver's own. A rehire's old Left row beside a
    working one does not count against them. `internal`: never a guest or an
    external; `active`: not Inactive either."""
    em = (email or "").strip().lower()
    if not em:
        return False
    out = ("offboarded", "inactive") if active else ("offboarded",)
    rows = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em).all()
    return any(r.id != leaving.id and (r.status or "") not in out
               and (not internal or (r.identity_type or "internal") == "internal") for r in rows)


def _takes_handover(db: Session, email: str, leaving: NexusEmployee) -> bool:
    """May `email` be named on Offboard to take the leaver's work: on the
    People list, working here, not a guest (Offboarding Handover's rule)."""
    return _works_here(db, email, leaving, internal=True, active=True)


def roles_held(db: Session, email: str) -> list:
    """The approver / owner settings that name them (Neil, 11/14/2026): the
    Review step lists each with where it is changed - nothing is changed
    for HR here, each setting has its own screen. [{label, where, link}]."""
    em = (email or "").strip().lower()
    if not em:
        return []
    from models import HrDepartment, HrJobOpening, NexusGroup, ShiftGroup, TicketDepartment

    def has(v) -> bool:
        if isinstance(v, list):
            return em in [str(x).strip().lower() for x in v]
        txt = str(v or "")
        if txt.strip().startswith("["):
            try:
                return em in [str(x).strip().lower() for x in json.loads(txt)]
            except ValueError:
                pass
        return em in [x.strip().lower() for x in txt.replace(";", ",").split(",")]

    out = []
    ents = db.query(HrEntity).all()
    names = {e.id: e.name or "Company" for e in ents}
    for e in ents:
        link = {"view": "admin-console", "sub": f"companies@{e.id}"}
        for label, val in (("HR Contact", e.hr_contact_email), ("IT Support Contact", e.it_contact_email),
                           ("Company Signatory", e.signatory_email),
                           ("Company Manager", list(e.manager_emails or []) + [e.manager_email or ""])):
            if has(val):
                out.append({"label": label, "where": e.name or "Company", "link": link})
    for d in db.query(HrDepartment).all():
        for label, val in (("Department Lead", d.lead_email), ("Department Backup", d.backup_email)):
            if has(val):
                out.append({"label": label, "where": f"{d.name} - {names.get(d.company_id, 'Company')}",
                            "link": {"view": "admin-console", "sub": f"companies@{d.company_id}"}})
    for d in db.query(TicketDepartment).all():
        for label, val in (("Ticket Desk Lead", d.lead_email), ("Ticket Desk Backup", d.backup_email),
                           ("Ticket Default Assignee", d.default_assignee_email)):
            if has(val):
                out.append({"label": label, "where": d.name or "Tickets",
                            "link": {"view": "admin-console", "sub": "tickets"}})
    for g in db.query(NexusGroup).filter(func.lower(NexusGroup.default_manager_email) == em).all():
        out.append({"label": "Default Manager For A Job Role", "where": g.name or "Job Role",
                    "link": {"view": "admin-console", "sub": "access"}})
    for g in db.query(ShiftGroup).filter((ShiftGroup.archived == 0) | (ShiftGroup.archived.is_(None))).all():
        if has(g.scheduler_emails):
            out.append({"label": "Scheduler", "where": g.name or "Team", "link": {"view": "shifts", "sub": "schedule"}})
    for o in (db.query(HrJobOpening).filter(func.lower(HrJobOpening.hiring_owner_email) == em,
                                            HrJobOpening.status.in_(("draft", "open", "paused"))).all()):
        out.append({"label": "Hiring Owner", "where": o.title or "Opening", "link": {"view": "hr", "sub": "hr-hiring"}})
    return out


def _separation_setting(db: Session, emp: NexusEmployee) -> Optional[HrPacketSetting]:
    return resolve_setting(db, emp.company or "", "separation", worker_type_of(emp.employment_type),
                           role_id_for_employee(db, emp))


def no_separation_package(company: str) -> str:
    return (f"No separation package is set up for {company} - add one under Settings > Hiring & Onboarding > "
            f"Hiring Documents, or offboard without documents.")


def separation_package_ready(db: Session, emp: NexusEmployee) -> bool:
    """Is there a separation package to send this person? The Offboard sheet
    asks before Review (12/22/2026: with none set up for any company the sheet
    still ticked Send The Separation Package, and every Review was refused)."""
    return _separation_setting(db, emp) is not None


def plan_separation(db: Session, user: dict, eid: str, inputs: dict, scope, lock: bool = False,
                    allow_left: bool = False) -> dict:
    emp = _load_employee(db, eid, scope, lock=lock)
    if emp.status == "offboarded" and not allow_left:
        raise PacketError(f"{emp.first_name} has already left.", 409)
    d = _separation_details(inputs or {})
    if d["offboarding"]["mailboxAction"] == "share" and not d["offboarding"]["delegateTo"]:
        raise PacketError("Pick who gets access to their mailbox.")
    if not allow_left:
        # Direct reports need a manager from the day they leave (Neil, 11/14/2026).
        reports = [r for r in direct_reports(db, emp) if r["kind"] == "manager"]
        to = d["offboarding"]["reportsTo"]
        if reports and not to:
            n = len(reports)
            raise PacketError(f"Pick who {'their' if n > 1 else 'their one'} direct report{'s' if n > 1 else ''} "
                              f"report{'' if n > 1 else 's'} to from now on.")
        if to:
            mgr = (db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == to,
                                                 NexusEmployee.status != "offboarded").first())
            if mgr is None or mgr.id == emp.id:
                raise PacketError("Pick someone in Nexus People who is staying to take over their direct reports.")
        # Whoever takes their work is a person who can receive it - the
        # backstop setting's own test (hr_handover.put_handover). The form
        # sent any address at all (People review, 12/29/2026).
        if d["offboarding"]["handoverTo"] and not _takes_handover(db, d["offboarding"]["handoverTo"], emp):
            raise PacketError("Pick someone on the People list who works here to take over their work.")
    name = (emp.display_name or f"{emp.first_name} {emp.last_name}").strip()
    entity = db.query(HrEntity).filter(HrEntity.id == emp.company).first() if emp.company else None
    company = entity.name if entity else "their company"
    # Where the paperwork goes (Neil): cut off now -> personal; still here -> work.
    personal, work = (emp.personal_email or "").strip().lower(), (emp.work_email or "").strip().lower()
    if d["immediate"]:
        to, kind_of, why = personal, "external", "their access ends today, so it goes to their personal email"
    elif work:
        to, kind_of, why = work, "internal", "they still have their work email until their last day"
    else:
        to, kind_of, why = personal, "external", "they have no work email, so it goes to their personal email"
    setting = _separation_setting(db, emp)
    tpl = (db.query(HrSignTemplate).filter(HrSignTemplate.id == setting.template_id).first()
           if setting else None)
    problems = setting_problems(db, setting) if setting else []
    package = d["send_package"] and bool(setting) and not problems
    merge, unresolved, parties = {}, [], []
    docplan = None
    if d["send_package"] and is_documents(setting):
        # Built from Documents (Oct 14): previewed here; the offboarding itself
        # goes ahead as always, the package waits for the verifier.
        import hr_checklists as hc
        import hr_packet_docs as hpd
        if not to:
            raise PacketError(f"Add {emp.first_name}'s personal email first - {why}.", 409)
        d["job_title"], d["department"] = emp.job_title or "", emp.department or ""
        d["send_kind"] = kind_of
        ctx = {"entity": entity, "owners": hc.role_owners(db, emp.company or ""), "sender": user["email"].lower(),
               "subject_email": to, "subject_emails": [emp.work_email, emp.personal_email], "subject_name": name,
               "subject_kind": kind_of, "manager_email": (emp.manager_email or "").strip().lower()}
        docplan = hpd.plan(db, setting, ctx=ctx, overrides=hpd.event_values(db, "separation", d), pay=None,
                           can_see_pay=False, employee_id=emp.id, entity_id=emp.company or "")
        package = True
    elif d["send_package"]:
        if not setting:
            raise PacketError(no_separation_package(company), 409)
        if problems:
            raise PacketError(f"The {company} separation package needs fixing: {problems[0]}", 409)
        if not to:
            raise PacketError(f"Add {emp.first_name}'s personal email first - {why}.", 409)
        merge = {"last_day": us_long_date(d["last_day"]), "separation_type": SEPARATION_TYPES[d["exit_type"]],
                 "job_title": emp.job_title or "", "department": emp.department or ""}
        merge.update(d["merge"])
        from routers.esign import resolve_template
        _snap, unresolved = resolve_template(db, tpl, employee_id=emp.id, entity_id=emp.company or "",
                                             overrides=merge)
        sender = {"name": person_name(db, user["email"]), "email": user["email"].lower()}
        mgr = (emp.manager_email or "").strip().lower()
        manager = {"name": person_name(db, mgr), "email": mgr} if mgr and mgr != work else None
        parties = _parties_for(tpl, setting.subject_role or "employee", name, to, kind_of, sender, manager=manager)
    return {"employee": emp, "details": d, "setting": setting, "template": tpl, "package": package,
            "docplan": docplan,
            "merge": merge, "unresolved": unresolved, "parties": parties, "subjectName": name,
            "to": to, "why": why, "company": company,
            "title": f"{EVENT_TITLES['separation']} - {name}",
            "subfolder": ((setting.egnyte_subfolder if setting else "") or "").strip() or DEFAULT_SUBFOLDERS["separation"]}


def separation_preview_out(plan: dict) -> dict:
    d, tpl = plan["details"], plan["template"]
    if plan.get("docplan") is not None:
        dp = plan["docplan"]
        return {"engine": "documents", "title": plan["title"], "company": plan["company"], "lastDay": d["last_day"],
                "immediate": d["immediate"], "sendTo": plan["to"], "why": plan["why"], "package": True,
                "packetName": plan["setting"].name or "", "documents": [x["name"] for x in dp["documents"]],
                "recipients": dp["recipients"], "verifier": dp["verifier"], "problems": dp["problems"],
                "unresolved": [], "entityId": plan["employee"].company or "",
                "egnyteSubfolder": plan["subfolder"]}
    return {
        "title": plan["title"], "company": plan["company"], "lastDay": d["last_day"],
        "immediate": d["immediate"], "sendTo": plan["to"], "why": plan["why"],
        "package": plan["package"], "templateName": tpl.name if tpl else "", "templateId": tpl.id if tpl else "",
        "entityId": plan["employee"].company or "", "emailMessage": (plan["setting"].email_message or "") if plan["setting"] else "",
        "documents": ([tpl.name] + [a.get("name", "document.pdf") for a in (tpl.attachments or []) if a.get("path")])
        if tpl and plan["package"] else [],
        "recipients": [{"order": p.ordinal, "role": p.role_key, "name": p.name, "email": p.email,
                        "isSubject": p.email == plan["to"]} for p in plan["parties"]],
        "unresolved": plan["unresolved"], "egnyteSubfolder": plan["subfolder"],
    }


def _separation_status_body(ev: HrLifeEvent):
    from routers.hr import StatusChangeIn
    d = ev.inputs or {}
    reason = f"{SEPARATION_TYPES.get(d.get('exit_type'), 'Left')}" + (f" - {d['reason']}" if d.get("reason") else "")
    return StatusChangeIn(status="offboarded", reason=reason, effectiveDate=d.get("last_day", ""),
                          offboarding=d.get("offboarding") or None)


_LEFT_RESULT = ("m365", "items", "handover", "teamsLeft", "cleared", "access", "problems")


def _still_waiting(db: Session, ev: HrLifeEvent, was: str) -> bool:
    """Lock the offboarding and read it again: is it still waiting to be
    applied, as it was (`was`) when this try began. The status change commits
    part way, which lets the lock go, and the pass and a person's own press
    can both be on one exit - only one of them runs the steps after it."""
    row = (db.query(HrLifeEvent).filter(HrLifeEvent.id == ev.id)
           .with_for_update().populate_existing().first())
    return row is not None and (row.apply_status or "") == was


def apply_separation_now(db: Session, ev: HrLifeEvent) -> dict:
    """Run the status change (Left) for an offboarding. Commits."""
    from routers.hr import apply_status_change
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).first()
    if not emp:
        ev.apply_status, ev.apply_note = "canceled", "The employee record is gone."
        db.commit()
        return {}
    retry, known, was = False, True, ev.apply_status or ""
    if emp.status == "offboarded":
        if ev.apply_status != "scheduled":
            ev.apply_status, ev.applied_at, ev.apply_note = "applied", _now(), "Already marked Left."
            db.commit()
            return {}
        # Left, but THIS offboarding never finished: an earlier try marked them
        # Left (apply_status_change commits that first) and a later step threw,
        # so the event stayed scheduled. This branch used to say "Already
        # marked Left" and stop - the reports kept naming the leaver and their
        # open asks were never handed on. Every step below only acts on what
        # is still outstanding, so it runs again here (People review, 12/29/2026).
        if not _still_waiting(db, ev, was):
            return {}
        retry, known = True, "left_result" in (ev.inputs or {})
        out = dict((ev.inputs or {}).get("left_result") or {})
    else:
        out = apply_status_change(db, emp, _separation_status_body(ev), ev.created_by)
        # What the status change did is kept on the event at once, so a retry
        # can still say it - items to return, a Microsoft 365 problem - when a
        # step below throws. Dropped again once the offboarding has applied.
        try:
            kept = json.loads(json.dumps({k: (out or {}).get(k) for k in _LEFT_RESULT if (out or {}).get(k)},
                                         default=str))
        except (TypeError, ValueError):
            kept = {}
        if _still_waiting(db, ev, was):
            ev.inputs = {**(ev.inputs or {}), "left_result": kept}
        db.commit()
        if not _still_waiting(db, ev, was):
            return out
    # Started when the exit was scheduled (Neil, 11/14/2026) - only an exit
    # that applies at once, or one scheduled before that, starts it here.
    start_exit_checklist(db, emp, ev)
    moved = reassign_reports(db, emp, ev)
    import hr_checklists
    hr_checklists.close_for_leaver(db, emp, ev.created_by or "nexus")
    # Their open asks go to their backup - after the reports moved, so a
    # rule that works its approver out live names the new manager (Neil,
    # 12/11/2026; leaver_asks.py).
    handed = {}
    try:
        import leaver_asks
        from routers.task_projects import resolve_handover_target
        to = resolve_handover_target(db, emp.work_email or "",
                                     (((ev.inputs or {}).get("offboarding") or {}).get("handoverTo") or ""))
        # Its own savepoint: a database error inside it must not take the
        # reports that just moved, or the rest of the offboarding, with it.
        with db.begin_nested():
            handed = leaver_asks.hand_on(db, emp, to, ev.created_by)
    except Exception as e:   # noqa: BLE001 - the offboarding goes on
        print(f"[life-events] open asks not handed on for {emp.id}: {e}")
    ev.apply_status, ev.applied_at = "applied", _now()
    ho = (out or {}).get("handover") or {}
    it = (out or {}).get("items") or {}
    bits = ["Finished the steps a first try left" if retry else "Marked Left"]
    if it.get("returnPending"):
        bits.append(f"{it['returnPending']} item(s) to return")
    if ho.get("reassigned"):
        bits.append(f"{ho['reassigned']} task(s) handed over")
    if (out or {}).get("teamsLeft"):
        bits.append(f"taken off {len(out['teamsLeft'])} task team(s)")
    import leaver_cleanup
    also = leaver_cleanup.words((out or {}).get("cleared") or {})
    if also:
        bits.append(f"also cleared: {also}")
    access = (out or {}).get("access") or {}
    if access.get("error"):
        bits.append("their job role and Access Groups could not be removed - take them out in Settings > People & Access")
    elif access:
        bits.append(f"removed from {leaver_cleanup.access_words(access)}")
    if moved:
        bits.append(moved)
    asks = handed.get("notices", 0)
    if asks:
        bits.append(f"{asks} open ask(s) sent to their backup")
    if handed.get("signers"):
        bits.append(f"{handed['signers']} envelope(s) need a new signer")
    m = (out or {}).get("m365") or {}
    import exit_statement
    if m.get("error"):
        # "No account at all" comes back as `none`, never as an error, so
        # every error here is something IT still has to do (12/14/2026).
        bits.append(f"M365: {m['error']}")
        exit_statement.flag(db, emp, "m365_issue", f"M365 issue: {m['error']}", event=ev)
    elif m.get("none"):
        bits.append(f"M365: {m['none']}")
    # Leaver steps that did not happen are said and flagged, each one (People
    # review, 12/29/2026): shifts not removed, logins not handed over, sessions
    # not ended. They were printed to the server log and nowhere else.
    problems = [str(p).strip() for p in ((out or {}).get("problems") or []) if str(p or "").strip()]
    for i, p in enumerate(problems, 1):
        bits.append(p)
        exit_statement.flag(db, emp, f"{exit_statement.STEP_CODE}:{i}", p, event=ev)
    rerouted = _package_follows_the_leaver(db, ev, emp)
    if rerouted:
        bits.append(rerouted)
    pk = live_package(db, emp.id)       # one sent by itself (Send Separation Package) follows them too
    if pk is not None and pk.id != ev.id:
        rerouted = _package_follows_the_leaver(db, pk, emp)
        if rerouted:
            bits.append(rerouted)
    if retry and not known:
        # The first try never said how the status change went, so its
        # Microsoft 365 steps cannot be vouched for.
        p = ("Microsoft 365 was not confirmed on the first try - check their sign-in is blocked and their "
             "licenses are released")
        bits.append(p)
        exit_statement.flag(db, emp, f"{exit_statement.STEP_CODE}:m365", p, event=ev)
    ev.inputs = {k: v for k, v in (ev.inputs or {}).items() if k != "left_result"}
    ev.apply_note = "; ".join(bits)
    ev.updated_at = _now()
    db.flush()
    exit_statement.record(db, emp, ev.created_by, "left", ev.apply_note)
    db.commit()
    return out


def start_exit_checklist(db: Session, emp: NexusEmployee, ev: HrLifeEvent) -> None:
    """The offboarding checklist for this exit, ONCE: started when the exit is
    scheduled (Neil, 11/14/2026 - the notice-period steps are due before the
    last day, and the final Time Sheet must be in before the lockout), or
    when it applies at once. Its id rides the event so the apply never
    starts a second one; an open one already there is adopted and dated
    from this last day. Flushes; the caller commits."""
    d = dict(ev.inputs or {})
    if not d.get("start_checklist") or d.get("checklist_id"):
        return
    import hr_checklists
    try:
        cl = hr_checklists.open_checklist(db, emp.id, "offboarding")
        if cl is None:
            cl = hr_checklists.start(db, emp, "offboarding", anchor_date=d.get("last_day", ""),
                                     exit_type=d.get("exit_type", ""), by=ev.created_by)
        elif cl.anchor_date != d.get("last_day", ""):
            hr_checklists.move_anchor(db, cl, d.get("last_day", ""), by=ev.created_by)
        ev.inputs = {**d, "checklist_id": cl.id}
        db.flush()
    except ValueError as e:
        print(f"[life-events] offboarding checklist not started for {emp.id}: {e}")


def reassign_reports(db: Session, emp: NexusEmployee, ev: HrLifeEvent) -> str:
    """Their direct reports report to the person HR picked on Offboard (Neil,
    11/14/2026), and whom they covered as Backup Manager goes back to the
    default backup. Runs when they become Left; the rows are locked (a
    People save racing it must not undo it). Recorded on the exit's
    activity. Returns the note for the record ('' = nothing moved). Only
    rows that still name the leaver are touched, so it is safe to run again."""
    em = (emp.work_email or "").strip().lower()
    to = (((ev.inputs or {}).get("offboarding") or {}).get("reportsTo") or "").strip().lower()
    if not em:
        return ""
    rows = (db.query(NexusEmployee)
            .filter(or_(func.lower(NexusEmployee.manager_email) == em,
                        func.lower(NexusEmployee.backup_manager_email) == em),
                    NexusEmployee.id != emp.id, NexusEmployee.status != "offboarded")
            .order_by(NexusEmployee.id).with_for_update().all())
    if not rows:
        return ""
    import exit_statement

    def named(r) -> str:
        return (r.display_name or f"{r.first_name or ''} {r.last_name or ''}").strip() or r.work_email

    # The leaver's own manager, when that person is staying.
    above = (emp.manager_email or "").strip().lower()
    above = above if above != em and _works_here(db, above, emp) else ""
    bits, trouble = [], ""
    has_reports = any((r.manager_email or "").strip().lower() == em for r in rows)
    # The pick was checked when the exit was scheduled, not on the last day:
    # by now that person may have left too (People review, 12/29/2026).
    if to and has_reports and not _works_here(db, to, emp):
        gone = person_name(db, to) or to
        if above:
            trouble = (f"{gone} was picked to take their direct reports but no longer works here - they went to "
                       f"{person_name(db, above) or above} instead")
        else:
            trouble = (f"{gone} was picked to take their direct reports but no longer works here - their reports "
                       f"still need a manager")
        to = above
    now, moved, cleared, lifted = _now(), [], [], []
    for r in rows:
        mine = (r.work_email or "").strip().lower()
        if (r.manager_email or "").strip().lower() == em and to and to != mine:
            r.manager_email, r.updated_at = to, now
            moved.append(named(r))
        elif (r.manager_email or "").strip().lower() == em and to:
            # The new manager was one of the leaver's own reports: they go up
            # to the leaver's manager. Skipped, they kept the leaver as their
            # manager and the offboarding never finished (People review, 12/29/2026).
            up = above if above != mine else ""
            r.manager_email, r.updated_at = up, now
            first = (r.first_name or "").strip() or named(r)
            lifted.append(f"{first} now reports to {person_name(db, up) or up}" if up
                          else f"{first} has no manager now")
        if (r.backup_manager_email or "").strip().lower() == em:
            r.backup_manager_email, r.updated_at = "", now
            cleared.append(named(r))
    db.flush()
    if moved:
        who = person_name(db, to) or to
        note = f"{len(moved)} direct report(s) now report to {who}: {', '.join(sorted(moved))}"
        exit_statement.record(db, emp, ev.created_by, "reports_moved", note)
        bits.append(f"{len(moved)} direct report(s) moved to {who}")
    for line in lifted:
        exit_statement.record(db, emp, ev.created_by, "reports_moved", line)
        bits.append(line)
    if trouble:
        exit_statement.flag(db, emp, exit_statement.REPORTS_CODE, trouble, event=ev)
        bits.append(trouble)
    if cleared:
        exit_statement.record(db, emp, ev.created_by, "backups_cleared",
                              f"No longer Backup Manager for: {', '.join(sorted(cleared))} - the default backup applies")
    return "; ".join(bits)


def _package_follows_the_leaver(db: Session, ev: HrLifeEvent, emp: NexusEmployee) -> str:
    """The person is Left now - their Nexus login and work mailbox are gone.
    A separation package that went to the WORK email (a future last day,
    Neil's rule) and is still unsigned can no longer be signed there, so it
    moves to their personal email as an external signer, the way an
    immediate offboarding sends it in the first place. Returns the note for
    the record ('' when there was nothing to move)."""
    if ev.status in ("intake", "review") and (ev.inputs or {}).get("send_kind") == "internal":
        # Not sent yet (Oct 14): when it is, it goes to their personal email.
        personal = (emp.personal_email or "").strip().lower()
        if not personal:
            _notify(db, ev.created_by, f"Separation Package Has Nowhere to Go - {ev.subject_name}",
                    f"{ev.subject_name} is Left and their work email is closed. Add their personal email on "
                    f"People before the package is sent.", ev, priority=1)
            return "package not sent yet - no personal email to send it to"
        ev.subject_email = personal
        ev.inputs = {**(ev.inputs or {}), "send_kind": "external"}
        return f"package will go to {personal}"
    if not ev.sign_request_id or ev.status not in ACTIVE:
        return ""
    req = db.query(HrSignRequest).filter(HrSignRequest.id == ev.sign_request_id).first()
    party = (db.query(HrSignParty)
             .filter(HrSignParty.request_id == ev.sign_request_id,
                     HrSignParty.email == (ev.subject_email or "").lower()).first())
    if not req or not party or req.status != "pending" or party.kind != "internal" \
            or party.status in ("signed", "declined"):
        return ""
    personal = (emp.personal_email or "").strip().lower()
    if not personal:
        _notify(db, ev.created_by, f"Separation Package Stuck - {ev.subject_name}",
                f"{ev.subject_name} is Left and can no longer sign in, and the separation package is still "
                f"unsigned. Add their personal email on People, then correct the recipient in Nexus Sign "
                f"(or void the package).", ev, priority=1)
        return "package still unsigned - no personal email to send it to"
    from routers import esign
    ev.subject_email = personal                      # before the re-invite: the email is built for the subject
    esign.reroute_party(db, req, party, email=personal, by=ev.created_by, kind="external",
                        why="work account closed on the last day")
    return f"unsigned package re-sent to {personal}"


PACKAGE_DEAD = ("declined", "voided", "expired")
APPLY_DEFERRED = ("Their offboarding is saved, but ending their access did not finish ({why}). Nexus tries "
                  "again on its next pass, within a few minutes - their access is ended then. Check People "
                  "in a few minutes.")


def _send_package(db: Session, user: dict, plan: dict, ev: HrLifeEvent, *, excluded_ack: bool,
                  ip: str = "", user_agent: str = "") -> None:
    """The separation package for `ev` - from Documents (waits for the
    verifier) or through Nexus Sign (the person signs first, the company
    countersigns after - hr_packet_docs.signing_flow / the template's
    order). No package: `ev` stays as it is. Flushes; the caller commits."""
    emp, d = plan["employee"], plan["details"]
    if plan.get("docplan") is not None:
        # The package is generated now and waits for the verifier (Oct 14);
        # the offboarding never waits on it.
        import hr_packet_docs as hpd
        ev.status, ev.completed_at, ev.documents = "review", "", []
        ev.inputs = {**dict(ev.inputs or d), "verifier_role": plan["setting"].verify_role or "hr",
                     "engine": "documents", "extra": dict(d.get("merge") or {})}
        db.flush()
        p = hpd.event_plan(db, ev, plan["setting"], sender=user["email"], can_see_pay=False)
        hpd.sync_documents(db, ev, plan["setting"], p, user["email"].lower())
        _ask_verifier(db, ev, p)
    elif plan["package"]:
        ev.status, ev.completed_at = "awaiting_sender", ""
        first = plan["parties"][0] if plan["parties"] else None
        sender_first = bool(first and first.email == user["email"].lower() and first.email != ev.subject_email)
        from fastapi import HTTPException
        from routers.esign import envelope_from_template
        try:
            out = envelope_from_template(
                db, user, plan["template"], parties=plan["parties"], title=plan["title"],
                employee_id=emp.id, entity_id=emp.company or "", merge=plan["merge"],
                message=plan["setting"].email_message or "", ip=ip, user_agent=user_agent,
                excluded_ack=excluded_ack, link_kind="life_event", link_id=ev.id,
                sender_signs_first=sender_first, prints_pay=pay_in_letter(plan["template"]))
        except HTTPException as e:
            raise PacketError(str(e.detail), e.status_code)
        ev.sign_request_id = out["id"]
        if not sender_first:
            ev.status = "sent"


def may_offboard(db: Session, user: dict, emp: NexusEmployee, details: Optional[dict] = None,
                 doing: str = "offboard") -> None:
    """Who may offboard this person (Neil, 12/29/2026): never someone above the
    caller's tier, an Administrator or themselves (people_guard.refuse_above),
    and Export Mailbox ticked on the form asks the standalone export's own
    rule - Offboard used to skip both. Raises a 403."""
    import people_guard
    people_guard.refuse_above(db, user, emp, doing)
    if ((details or {}).get("offboarding") or {}).get("exportRequested"):
        from routers.hr import _assert_may_export
        _assert_may_export(db, user, emp)


def send_separation(db: Session, user: dict, eid: str, inputs: dict, scope, *, excluded_ack: bool,
                    ip: str = "", user_agent: str = "") -> tuple:
    plan = plan_separation(db, user, eid, inputs, scope, lock=True)
    emp, d = plan["employee"], plan["details"]
    may_offboard(db, user, emp, d)      # before anything is scheduled or applied
    if plan["unresolved"]:
        raise PacketError("Fill in: " + ", ".join(plan["unresolved"]) + ".")
    busy = (db.query(HrLifeEvent).filter(HrLifeEvent.employee_id == emp.id, HrLifeEvent.kind == "separation",
                                         HrLifeEvent.apply_status == "scheduled").first())
    # One exit, one package (Neil, 11/14/2026): a scheduled exit whose
    # paperwork is open, signed, or never had any is never silently replaced
    # - a new date is Change Last Day, which keeps the package.
    if busy and busy.status not in PACKAGE_DEAD:
        raise PacketError("An offboarding is already scheduled for them - use Change Last Day to move it, or "
                          "Cancel Offboarding first.", 409)
    now = _now()
    carried = {}
    if busy:
        # Scheduled, but its paperwork was declined, voided or expired: this
        # send replaces it (same person, fresh package, new details) instead
        # of forcing HR to cancel and re-enter everything. The checklist
        # already started for it carries over.
        busy.apply_status = "canceled"
        busy.apply_note = f"Replaced by a new offboarding on {us_date(now)}"
        busy.updated_at = now
        if (busy.inputs or {}).get("checklist_id"):
            carried["checklist_id"] = busy.inputs["checklist_id"]
    ev = HrLifeEvent(id=str(uuid.uuid4()), kind="separation", status="completed",
                     entity_id=emp.company or "", employee_id=emp.id, subject_name=plan["subjectName"],
                     subject_email=plan["to"] or "", setting_id=plan["setting"].id if plan["setting"] else "",
                     template_id=plan["template"].id if plan["template"] else "", inputs={**dict(d), **carried},
                     effective_date=d["last_day"], apply_status="scheduled",
                     created_by=user["email"].lower(), created_at=now, updated_at=now, completed_at=now)
    db.add(ev)
    _send_package(db, user, plan, ev, excluded_ack=excluded_ack, ip=ip, user_agent=user_agent)
    if busy is not None and carried.get("checklist_id"):
        _move_checklist(db, ev, d["last_day"], user["email"].lower())
    db.flush()
    _alert_payroll(db, emp, d["last_day"])
    db.commit()
    result = {}
    if d["immediate"]:
        result = _apply_now_or_defer(db, ev)
    else:
        # The checklist starts now, not on the last day (Neil, 11/14/2026):
        # its notice-period steps are due before the last day.
        start_exit_checklist(db, emp, ev)
        import exit_statement
        exit_statement.record(db, emp, ev.created_by, "scheduled", f"Last day {us_date(d['last_day'])}")
        for to in {ev.created_by, (emp.manager_email or "").lower()} - {""}:
            _notify(db, to, f"Offboarding Scheduled - {ev.subject_name}",
                    f"{ev.subject_name}'s last day is {us_date(d['last_day'])}. Nexus marks them Left the morning "
                    f"after (items, tasks, Microsoft 365) by itself.", ev)
        db.commit()
    return ev, result


def _apply_now_or_defer(db: Session, ev: HrLifeEvent) -> dict:
    """Mark them Left now. The exit is already saved as scheduled; when the
    leaver steps fail part way (Graph, a lock, anything but a PacketError),
    nothing is left half done and silent: the event stays scheduled for an
    immediate exit, the next pass (apply_due_separations) runs it again, and
    the caller hears clearly that access ends then."""
    eid = ev.id
    try:
        return apply_separation_now(db, ev)
    except PacketError:
        raise
    except Exception as e:      # noqa: BLE001 - said to the caller, retried by the pass
        db.rollback()
        why = f"{type(e).__name__}: {str(e)[:160]}"
        print(f"[life-events] immediate offboarding {eid} deferred to the next pass: {why}")
        row = db.query(HrLifeEvent).filter(HrLifeEvent.id == eid).first()
        if row is not None and row.apply_status == "scheduled":
            row.inputs = {**(row.inputs or {}), "immediate": True}
            row.apply_note = f"Access not ended yet - Nexus retries on its next pass ({why})"
            row.updated_at = _now()
            db.commit()
        raise PacketError(APPLY_DEFERRED.format(why=why), 502)


def _move_checklist(db: Session, ev: HrLifeEvent, last_day: str, by: str) -> None:
    cid = (ev.inputs or {}).get("checklist_id")
    if not cid:
        return
    import hr_checklists
    from models import HrChecklist
    cl = db.query(HrChecklist).filter(HrChecklist.id == cid).first()
    if cl is not None and cl.status == "open":
        hr_checklists.move_anchor(db, cl, last_day, by=by)


def change_last_day(db: Session, ev: HrLifeEvent, last_day: str, actor: str) -> dict:
    """Change Last Day (Neil, 11/14/2026): the scheduled exit moves - its
    date, the checklist's due dates and the exit record - and the package
    is NEVER voided or sent again. A day of today or earlier means their
    access ends now (the screen holds to confirm it, like Offboard Now).
    Commits. Returns the leaver steps' result when it applied now."""
    if ev.kind != "separation" or ev.apply_status != "scheduled":
        raise PacketError("Only an offboarding that hasn't happened yet can be moved.", 409)
    day = (last_day or "").strip()[:10]
    try:
        datetime.strptime(day, "%Y-%m-%d")
    except ValueError:
        raise PacketError("Enter their last day.")
    old = ev.effective_date or (ev.inputs or {}).get("last_day", "")
    if day == old:
        raise PacketError(f"Their last day is already {us_date(day)}.", 409)
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).with_for_update().first()
    if emp is None:
        raise PacketError("The employee record is gone.", 404)
    now_ = day <= _today()
    ev.inputs = {**(ev.inputs or {}), "last_day": day, "immediate": now_}
    ev.effective_date, ev.updated_at = day, _now()
    _move_checklist(db, ev, day, actor)
    db.flush()
    import exit_statement
    exit_statement.move_last_day(db, emp, old, day, actor)
    _alert_payroll(db, emp, day)
    if now_:
        db.commit()
        return _apply_now_or_defer(db, ev)
    for to in {ev.created_by, actor, (emp.manager_email or "").lower()} - {""}:
        _notify(db, to, f"Last Day Moved - {ev.subject_name}",
                f"{ev.subject_name}'s last day is now {us_date(day)} (was {us_date(old)}). Nexus marks them Left "
                f"the morning after. The separation package was not changed.", ev)
    db.commit()
    return {}


def scheduled_exit(db: Session, employee_id: str) -> Optional[HrLifeEvent]:
    return (db.query(HrLifeEvent).filter(HrLifeEvent.employee_id == employee_id, HrLifeEvent.kind == "separation",
                                         HrLifeEvent.apply_status == "scheduled")
            .order_by(HrLifeEvent.created_at.desc()).first())


def live_package(db: Session, employee_id: str) -> Optional[HrLifeEvent]:
    """The separation package still in play for this person: out, waiting
    for review, or signed. None = there is none (never sent, declined,
    voided or expired) - Send Separation Package may send one."""
    rows = (db.query(HrLifeEvent).filter(HrLifeEvent.employee_id == employee_id, HrLifeEvent.kind == "separation",
                                         HrLifeEvent.apply_status != "canceled")
            .order_by(HrLifeEvent.created_at.desc()).all())
    for ev in rows:
        if ev.status in OPEN:
            return ev
        if ev.status == "completed" and (ev.sign_request_id or (ev.inputs or {}).get("paper_path")
                                         or ev.documents):
            return ev
    return None


def send_separation_package(db: Session, user: dict, eid: str, inputs: dict, scope, *, excluded_ack: bool,
                            preview: bool = False, ip: str = "", user_agent: str = ""):
    """Send Separation Package (Neil, 11/14/2026) to someone already Left -
    or on a scheduled exit whose package was never sent or died - WITHOUT
    touching their status, their last day or anything else of the exit. It
    goes to their personal email once they have left; the signing order is
    the package's own (they sign first, the company countersigns after).
    Refused while a package is out or signed. `preview`: the plan only."""
    emp = _load_employee(db, eid, scope, lock=not preview)
    import exit_statement
    ex = exit_statement.exit_of(db, emp)
    if ex is None or not ex.get("lastDay"):
        raise PacketError(f"{emp.first_name} is not leaving - use Offboard.", 409)
    if emp.status != "offboarded" and ex.get("applied"):
        raise PacketError(f"{emp.first_name} is not Left - use Offboard.", 409)
    live = live_package(db, emp.id)
    if live is not None:
        word = "signed" if live.status == "completed" else "already out"
        raise PacketError(f"Their separation package is {word} - open it on their profile.", 409)
    sched = scheduled_exit(db, emp.id)
    src = (sched.inputs if sched is not None else None) or {}
    body = {**(inputs or {}), "last_day": ex["lastDay"], "send_package": True, "start_checklist": False,
            "exit_type": (inputs or {}).get("exit_type") or ex.get("exitType") or src.get("exit_type") or "",
            "offboarding": {"mailboxAction": "remove"}}
    plan = plan_separation(db, user, eid, body, scope, lock=not preview, allow_left=True)
    if not plan["package"]:
        raise PacketError(f"No separation package is set up for {plan['company']}.", 409)
    if preview:
        return plan
    if plan["unresolved"]:
        raise PacketError("Fill in: " + ", ".join(plan["unresolved"]) + ".")
    d, now = plan["details"], _now()
    # Its own event, never the exit itself (apply_status ''): the last day,
    # the status and the leaver steps stay exactly where they are.
    ev = HrLifeEvent(id=str(uuid.uuid4()), kind="separation", status="completed",
                     entity_id=emp.company or "", employee_id=emp.id, subject_name=plan["subjectName"],
                     subject_email=plan["to"] or "", setting_id=plan["setting"].id if plan["setting"] else "",
                     template_id=plan["template"].id if plan["template"] else "",
                     inputs={**dict(d), "package_only": True, "send_kind": "external" if d["immediate"] else "internal"},
                     effective_date=d["last_day"], apply_status="",
                     apply_note="Separation package sent after the offboarding",
                     created_by=user["email"].lower(), created_at=now, updated_at=now, completed_at=now)
    db.add(ev)
    _send_package(db, user, plan, ev, excluded_ack=excluded_ack, ip=ip, user_agent=user_agent)
    db.flush()
    exit_statement.record(db, emp, user["email"].lower(), "package_sent", f"Separation package sent to {plan['to']}")
    db.commit()
    return ev


def cancel_separation(db: Session, ev: HrLifeEvent, actor: str) -> None:
    if ev.kind != "separation" or ev.apply_status != "scheduled":
        raise PacketError("Only an offboarding that hasn't happened yet can be canceled.", 409)
    ev.apply_status = "canceled"
    ev.apply_note = f"Canceled by {actor}"
    ev.updated_at = _now()
    _cancel_exit_checklist(db, ev)
    if ev.status in ("intake", "review"):
        void_open(db, ev, actor)       # never sent: its documents are archived
        return
    if ev.sign_request_id and ev.status in ACTIVE:
        from routers.esign import void_request
        db.commit()
        void_request(ev.sign_request_id, user={"email": actor}, db=db)
        return
    db.commit()


def _cancel_exit_checklist(db: Session, ev: HrLifeEvent) -> None:
    """A canceled offboarding takes its checklist with it (Neil, 11/14/2026):
    canceled, its owners' tasks close (sync_tasks). Done steps stay done."""
    cid = (ev.inputs or {}).get("checklist_id")
    if not cid:
        return
    import hr_checklists
    from models import HrChecklist
    cl = db.query(HrChecklist).filter(HrChecklist.id == cid).with_for_update().first()
    if cl is not None and cl.status == "open":
        cl.status, cl.closed_at = "cancelled", _now()
        hr_checklists.sync_tasks(db, cl)
        db.flush()


def _start_missing_exit_checklists(db: Session, today: str, limit: int = 50) -> int:
    """An exit scheduled before checklists started at scheduling (11/14/2026)
    with "Start the offboarding checklist" ticked has none yet: start it now,
    so its notice-period steps are not held until the morning after the last
    day. start_exit_checklist is once-only (the checklist id rides the
    event), so this costs one read once every such exit has one. Commits."""
    n = 0
    rows = (db.query(HrLifeEvent).filter(HrLifeEvent.kind == "separation",
                                         HrLifeEvent.apply_status == "scheduled",
                                         HrLifeEvent.effective_date >= today)
            .limit(limit * 4).all())
    for ev in rows:
        d = ev.inputs or {}
        if n >= limit or not d.get("start_checklist") or d.get("checklist_id"):
            continue
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).first()
        if emp is None:
            continue
        try:
            start_exit_checklist(db, emp, ev)
            db.commit()
            n += 1
        except Exception as e:      # tried again on the next pass
            db.rollback()
            print(f"[life-events] offboarding checklist {ev.id} not started: {type(e).__name__}: {e}")
    return n


def apply_due_separations(limit: int = 20) -> int:
    """The last day is over: mark them Left (point 5, Pranshu Oct 8). Runs
    the morning AFTER the last day in BUSINESS_TZ - the person works their
    last day with their email and Nexus intact; cutting them off at midnight
    UTC would be mid-afternoon the day before in California. An exit meant
    to apply at once (a last day of today) whose leaver steps did not finish
    is picked up here too (11/14/2026) - access is never left on quietly."""
    if job_switch.off("life_events"):   # Workflows > Automations switch
        return 0
    from database import SessionLocal
    db = SessionLocal()
    n = 0
    try:
        today = _today()
        _start_missing_exit_checklists(db, today)
        ids = [r.id for r in db.query(HrLifeEvent).filter(HrLifeEvent.kind == "separation",
                                                           HrLifeEvent.apply_status == "scheduled",
                                                           HrLifeEvent.effective_date <= today)
               .order_by(HrLifeEvent.effective_date).limit(limit * 5).all()]
        for eid in ids:
            if n >= limit:
                break
            ev = (db.query(HrLifeEvent).filter(HrLifeEvent.id == eid, HrLifeEvent.apply_status == "scheduled")
                  .with_for_update().first())
            if not ev:
                continue
            if (ev.effective_date or "") >= today and not (ev.inputs or {}).get("immediate"):
                db.rollback()            # their last day is today: they keep working it
                continue
            try:
                apply_separation_now(db, ev)
                _notify(db, ev.created_by, f"{ev.subject_name} Is Now Left",
                        f"Their last day was {us_date(ev.effective_date)}. {ev.apply_note}.", ev)
                db.commit()
                n += 1
            except Exception as e:      # retried on the next pass
                db.rollback()
                print(f"[life-events] offboarding {eid} not applied: {type(e).__name__}: {e}")
    finally:
        db.close()
    return n

def _apply_separation_signed(db: Session, ev: HrLifeEvent, req: HrSignRequest) -> None:
    ev.apply_note = (ev.apply_note + "; " if ev.apply_note else "") + "Separation package signed"


_APPLY["separation"] = _apply_separation_signed


def _apply_probation_signed(db: Session, ev: HrLifeEvent, req: HrSignRequest) -> None:
    import hr_probation
    hr_probation.letter_signed(db, ev, req)


_APPLY["probation"] = _apply_probation_signed


# ── Egnyte filing ────────────────────────────────────────────────────────────

# How long a filing waits out a busy Egnyte: in the background, and while HR
# watches (a browser request, with the person's rows locked).
FILING_PATIENCE_S, BY_HAND_PATIENCE_S = 60, 8
EGNYTE_BUSY = "Egnyte is busy right now and is not taking files."


def _filing_trouble(e: Exception) -> str:
    """What stopped a filing, in words. Egnyte limits how many calls Nexus may
    make a second and a day; past that it is busy, never a missing folder."""
    if getattr(e, "status", 0) == 429:
        return EGNYTE_BUSY
    return f"{type(e).__name__}: {str(e)[:200]}"


def file_one(db: Session, ev: HrLifeEvent, folder: str = "") -> tuple:
    """_file_one, waiting out a busy Egnyte from the first call to the last."""
    import services.egnyte as svc
    with svc.patient(FILING_PATIENCE_S):
        return _file_one(db, ev, folder)


def _file_one(db: Session, ev: HrLifeEvent, folder: str = "") -> tuple:
    """Create the person's Egnyte folder (if needed) and file the sealed packet
    and any signer attachments into its event subfolder. (ok, message).

    `folder` (File Manually, Oct 15 2026): an Egnyte folder HR picked when the
    wired one cannot be made - it must already exist; nothing above it is
    created, so a typo can never invent a company's folder tree."""
    from routers import esign
    import egnyte_wiring
    import services.egnyte as svc
    req = db.query(HrSignRequest).filter(HrSignRequest.id == ev.sign_request_id).first()
    paper = (ev.inputs or {}).get("paper_path") or ""      # signed on paper: the scan is what is filed
    if not paper and (not req or req.status != "completed" or not req.final_pdf_path):
        return False, "The signed packet is not sealed yet."
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).first() if ev.employee_id else None
    if not emp:
        return False, "There is no employee record to file this under."
    if not svc.configured():
        return False, "Egnyte is not connected."
    if folder:
        # The folder itself first - one call, where the walk down to it is one per level.
        found = svc.norm(folder) if egnyte_wiring._exists(folder) else egnyte_wiring._match_path(folder)
        if not found:
            return False, f"There is no folder {svc.norm(folder)} in Egnyte - check the path, or create it there first."
        folder = found
    else:
        # A new hire's offer and packet go in a folder that is really theirs
        # (provision_person_folder's new_hire).
        try:
            folder = egnyte_wiring.provision_person_folder(emp, db, new_hire=ev.kind in ("offer", "hire"))
        except ValueError as e:
            return False, str(e)
    setting = db.query(HrPacketSetting).filter(HrPacketSetting.id == ev.setting_id).first() if ev.setting_id else None
    sub = _safe_name((setting.egnyte_subfolder if setting else "") or DEFAULT_SUBFOLDERS.get(ev.kind, ""), 60)
    target = egnyte_wiring.person_subfolder(folder, sub)
    blob = esign._storage_fetch(esign._DOC_BUCKET, paper or req.final_pdf_path)
    if not blob.is_success:
        return False, "Could not read the sealed packet from storage."
    day = ((ev.completed_at if paper else req.completed_at) or _now())[:10]
    ext = paper.rsplit(".", 1)[-1] if "." in paper.rsplit("/", 1)[-1] else "pdf"
    name = (f"{day} - {event_title(ev) or 'Document'} - {_safe_name(ev.subject_name, 60)} "
            f"({'signed on paper' if paper else 'signed'}).{ext}")
    svc.upload_file(f"{target}/{name}", blob.content)
    if paper:
        return True, f"{target}/{name}"
    req.egnyte_folder = target          # where it went; attachments follow it
    n_att = esign._egnyte_push_attachments(db, req)
    esign._log(db, req.id, "archived", f"filed in Egnyte {target}/{name}"
               + (f", with {n_att} attachment{'s' if n_att != 1 else ''}" if n_att else ""))
    return True, f"{target}/{name}"


FILED_BY_HAND = "filed_by_hand"


def file_by_hand(db: Session, ev: HrLifeEvent, folder: str, by: str) -> list:
    """File Manually (Pranshu, Oct 15 2026): when automatic filing fails, HR
    picks the Egnyte folder and every signed, unfiled packet for the same
    person (the offer letter and the hiring packet together) is filed there.
    Each one filed is marked filed by hand - the card leaves the profile at
    once. Returns the events it tried; raises PacketError when none could be
    filed. Commits."""
    folder = (folder or "").strip()
    if not folder:
        raise PacketError("Paste the Egnyte folder to file into.")
    q = db.query(HrLifeEvent).filter(HrLifeEvent.status == "completed", HrLifeEvent.filing_status != "filed")
    if ev.employee_id:
        q = q.filter(HrLifeEvent.employee_id == ev.employee_id)
    else:
        q = q.filter(HrLifeEvent.id == ev.id)
    events = q.order_by(HrLifeEvent.completed_at).with_for_update().all()
    if not events:
        raise PacketError("Nothing left to file - it is already in Egnyte.", 409)
    import services.egnyte as svc
    errors, busy = [], False
    for one in events:
        try:
            if busy:                # Egnyte just said so: another try only adds to it
                raise busy
            with svc.patient(BY_HAND_PATIENCE_S):
                ok, msg = file_one(db, one, folder)
        except Exception as e:      # Egnyte/network trouble
            ok, msg = False, _filing_trouble(e)
            busy = e if msg == EGNYTE_BUSY else busy
        one.updated_at = _now()
        if ok:
            one.filing_status, one.filing_path, one.filing_error, one.filing_next_at = "filed", msg, "", ""
            one.flags = [f for f in (one.flags or []) if f.get("code") != FILED_BY_HAND] + [
                {"code": FILED_BY_HAND, "message": f"Filed by hand by {by} into {folder}"}]
        else:
            one.filing_error = msg[:500]
            errors.append(msg)
    db.commit()
    if len(errors) == len(events):
        raise PacketError(f"{EGNYTE_BUSY} The folder is fine and nothing is lost - try File Manually again in a few "
                          "minutes." if errors[0] == EGNYTE_BUSY else errors[0], 409 if busy else 400)
    return events


def run_filing(db: Session, ev: HrLifeEvent) -> None:
    """One filing attempt with retry bookkeeping. Commits."""
    try:
        ok, msg = file_one(db, ev)
    except Exception as e:      # Egnyte/network trouble - retry later
        ok, msg = False, _filing_trouble(e)
    ev.updated_at = _now()
    if ok:
        ev.filing_status, ev.filing_path, ev.filing_error, ev.filing_next_at = "filed", msg, "", ""
    else:
        ev.filing_attempts = (ev.filing_attempts or 0) + 1
        ev.filing_error = msg[:500]
        # A busy Egnyte is never given up on: its daily limit starts over by the next day.
        if ev.filing_attempts >= len(FILING_BACKOFF_MIN) and msg != EGNYTE_BUSY:
            ev.filing_status, ev.filing_next_at = "failed", ""
            # Whoever sent it, and HR (Pranshu, 12/09/2026: HR files it by hand).
            import hr_probation
            from routers.hr import _hr_notify
            emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).first() if ev.employee_id else None
            for to in sorted({(ev.created_by or "").strip().lower(), *(hr_probation.hr_recipients(db, emp) if emp else [])} - {""}):
                _hr_notify(db, to, f"Not Filed in Egnyte - {ev.subject_name}",
                           f"The signed {EVENT_TITLES.get(ev.kind, 'packet').lower()} is safe in Nexus, but it "
                           f"could not be filed in Egnyte: {msg} Fix it and use Retry Filing, or File Manually, "
                           f"on their Documents tab.", ref_id=ev.id, requested_by="nexus-sign",
                           action=_documents_action(emp))
        else:
            wait = FILING_BACKOFF_MIN[min(ev.filing_attempts, len(FILING_BACKOFF_MIN)) - 1]
            ev.filing_status = "pending"
            ev.filing_next_at = (datetime.now(timezone.utc) + timedelta(minutes=wait)).isoformat()
    db.commit()


def process_due(limit: int = 10) -> int:
    """The filing pass: every completed event whose filing is due. Runs in a
    worker thread (life_events_loop), never on the event loop."""
    if job_switch.off("life_events"):   # Workflows > Automations switch
        return 0
    from database import SessionLocal
    db = SessionLocal()
    done = 0
    try:
        now = _now()
        ids = [r.id for r in (db.query(HrLifeEvent)
                              .filter(HrLifeEvent.filing_status == "pending",
                                      HrLifeEvent.filing_next_at != "",
                                      HrLifeEvent.filing_next_at <= now)
                              .order_by(HrLifeEvent.filing_next_at).limit(limit).all())]
        for eid in ids:
            ev = (db.query(HrLifeEvent).filter(HrLifeEvent.id == eid,
                                               HrLifeEvent.filing_status == "pending")
                  .with_for_update().first())
            if ev:
                run_filing(db, ev)
                done += 1
                if ev.filing_error == EGNYTE_BUSY:
                    break           # the rest would only wait too; they stay due for the next pass
    finally:
        db.close()
    return done


_mailbox_pass_at = 0.0


def release_shared_mailboxes() -> int:
    """Hourly: leavers whose mailbox IT has converted to shared since (see
    hr.finish_shared_mailbox)."""
    global _mailbox_pass_at
    import time
    from routers.hr import _entra_writes_enabled, finish_shared_mailbox
    if job_switch.off("life_events") or not _entra_writes_enabled() or time.monotonic() - _mailbox_pass_at < 3600:
        return 0
    _mailbox_pass_at = time.monotonic()
    from database import SessionLocal
    db = SessionLocal()
    n = 0
    try:
        waiting = [r.id for r in db.query(HrLifeEvent).filter(HrLifeEvent.kind == "separation",
                                                              HrLifeEvent.apply_status == "applied").all()
                   if ((r.inputs or {}).get("offboarding") or {}).get("releaseWhenShared")
                   and not (r.inputs or {}).get("mailbox_released_at")]
        for eid in waiting:
            try:
                ev = db.query(HrLifeEvent).filter(HrLifeEvent.id == eid).with_for_update().first()
                n += bool(ev is not None and finish_shared_mailbox(db, ev))
                db.commit()
            except Exception as e:      # tried again in an hour
                db.rollback()
                print(f"[life-events] shared mailbox {eid} not finished: {type(e).__name__}: {e}")
    finally:
        db.close()
    return n


async def life_events_loop():
    """Files signed packets into Egnyte (and, later, applies dated changes).
    Blocking work goes to a thread - see CLAUDE.md, never on the loop."""
    await asyncio.sleep(75)   # let startup settle
    while True:
        try:
            await asyncio.to_thread(process_due)
        except Exception as e:
            print(f"[life-events] filing pass failed: {e}")
        try:
            await asyncio.to_thread(apply_due_separations)
        except Exception as e:
            print(f"[life-events] offboarding pass failed: {e}")
        try:
            await asyncio.to_thread(release_shared_mailboxes)
        except Exception as e:
            print(f"[life-events] shared mailbox pass failed: {e}")
        try:
            # Signed Time Sheets whose Egnyte filing failed (Oct 20 2026) -
            # a bounded retry, see timesheet_filing.py.
            import timesheet_filing
            await asyncio.to_thread(timesheet_filing.process_due)
        except Exception as e:
            print(f"[life-events] time sheet filing retry failed: {e}")
        try:
            # Issued HR letters an employee requested (hr_letters.py, Oct 27 2026).
            import hr_letters
            await asyncio.to_thread(hr_letters.process_filing)
        except Exception as e:
            print(f"[life-events] HR letter filing failed: {e}")
        try:
            # What new hires uploaded (hire_documents.py, 12/22/2026).
            await asyncio.to_thread(hire_documents.process_filing)
        except Exception as e:
            print(f"[life-events] hire document filing failed: {e}")
        try:
            # Training certificates into each person's Egnyte folder (kb_certificate.py, 01/01/2027).
            import kb_certificate
            await asyncio.to_thread(kb_certificate.process_filing)
        except Exception as e:
            print(f"[life-events] training certificate filing failed: {e}")
        try:
            # Leave year end (Oct 27 2026): once a day, settle each person's
            # last closed leave year - leave_year_end.py. Idempotent.
            import leave_year_end
            ye = await asyncio.to_thread(leave_year_end.run_due)
            if ye and (ye.get("rows") or ye.get("failed")):
                print(f"[life-events] leave year end: {ye.get('rows')} rows, {len(ye.get('failed') or [])} failed")
        except Exception as e:
            print(f"[life-events] leave year end failed: {e}")
        try:
            # California vacation (ca_vacation.py): once a day. Off until its policy is saved.
            import ca_vacation
            cv = await asyncio.to_thread(ca_vacation.run_due)
            if cv and (cv.get("rows") or cv.get("failed")):
                print(f"[life-events] California vacation: {cv['rows']} rows, {len(cv['failed'])} failed")
        except Exception as e:
            print(f"[life-events] California vacation failed: {e}")
        await asyncio.sleep(LOOP_EVERY_SEC)


# ── Federal forms in Nexus Sign (Neil, 11/02/2026) ───────────────────────────
# The W-4, the I-9 and the Direct Deposit Authorization ride a hiring packet
# (link_kind 'life_event', documents carrying `formKind`) or go out by
# themselves from the person record (link_kind 'federal_form', link_id
# "<employee id>:<kind>", the form as the source PDF). What happens when they
# are signed lives here, once, for both doors: the HR contact hears when I-9
# Section 2 is due the moment the person signs Section 1; a signed direct
# deposit lands on Pay & Benefits (emp.bank, the hr_comp-gated column, the way
# _apply_hire_details writes it) from the decrypted values; the Accounting
# owner gets one bell per signed payroll form pointing at the person's
# Documents tab. The SSN is never read, decrypted or copied anywhere - the
# sealed PDF is its only home.

FEDERAL_LINK_KIND = "federal_form"
_S2_REF = "fedform-s2:"          # one Section 2 bell per envelope (settled: bell_checks/federal_forms.py)
_SIGNED_REF = "fedform-signed:"  # one payroll bell per envelope and form


def _form_entries(req: HrSignRequest) -> list:
    from routers.esign import _form_entries as entries
    return entries(req)


def _form_party(db: Session, req: HrSignRequest, fields: list, source: str):
    """The party who owns a form's `source` boxes ("person" / "hr")."""
    roles = {f.get("role") for f in fields if isinstance(f, dict) and f.get("source") == source}
    if not roles:
        return None
    return (db.query(HrSignParty).filter(HrSignParty.request_id == req.id, HrSignParty.role_key.in_(roles))
            .order_by(HrSignParty.ordinal).first())


def _form_subject(db: Session, req: HrSignRequest) -> tuple:
    """(employee or None, display name, start date ISO) for a form envelope."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == req.employee_id).first() if req.employee_id else None
    ev = _for(db, req) if (req.link_kind or "") == "life_event" else None
    name = ""
    start = ""
    if emp is not None:
        name = (emp.display_name or f"{emp.first_name} {emp.last_name}").strip()
        start = (emp.start_date or "")[:10]
    if ev is not None:
        name = name or ev.subject_name or ""
        start = start or str((ev.inputs or {}).get("start_date") or "")[:10]
    if not name and req.candidate_id:
        cand = db.query(HrCandidate).filter(HrCandidate.id == req.candidate_id).first()
        if cand:
            name = f"{cand.first_name} {cand.last_name or ''}".strip()
    return emp, name, start


def _hr_contact_for(db: Session, entity_id: str) -> list:
    ent = db.query(HrEntity).filter(HrEntity.id == entity_id).first() if entity_id else None
    out = [e.strip().lower() for e in ((ent.hr_contact_email if ent else "") or "").split(",") if e.strip()]
    if out:
        return out
    import hr_checklists
    return list(hr_checklists.global_admins(db))


def _fed_bell(db: Session, to: str, ref: str, title: str, body: str, action: dict, priority: int = 0) -> bool:
    """One bell per ref and recipient, written once (never a duplicate from a
    re-run hook); True when written."""
    from routers.hr import _hr_notify
    to = (to or "").strip().lower()
    if not to:
        return False
    if (db.query(NexusNotification.id).filter(NexusNotification.ref_id == ref, NexusNotification.recipient == to)
            .first()) is not None:
        return False
    _hr_notify(db, to, title, body, ref_id=ref, requested_by="nexus-sign", action=action, priority=priority)
    return True


def _documents_action(emp: Optional[NexusEmployee]) -> dict:
    """The bell lands on the person's Documents tab (hr-documents-<id>, the
    hr-probation-<id> pattern HR.jsx already reads)."""
    if emp is None:
        return {"view": "hr", "sub": "hr-people"}
    return {"view": "hr", "sub": f"hr-documents-{emp.id}", "label": "Open Documents"}


def federal_progress(db: Session, req: HrSignRequest) -> None:
    """A party signed. The person signing I-9 Section 1 starts HR's clock:
    Section 2 is due 3 business days from the first day of employment (the
    checklist's ON-23 rule), and the person's ON-18 ticks now."""
    import hr_checklists as hc
    emp, name, start = _form_subject(db, req)
    for kind, fields in _form_entries(req):
        if kind != "i9":
            continue
        person = _form_party(db, req, fields, "person")
        if person is None or person.status != "signed":
            continue
        hr_party = _form_party(db, req, fields, "hr")
        if hr_party is not None and hr_party.status == "signed":
            # Section 2 is signed: the ask is answered (bell_settle), even
            # while the packet still waits on someone else.
            import bell_settle
            bell_settle.settle(db, ref_id=f"{_S2_REF}{req.id}")
            continue
        day = start or _today()
        holidays = hc._holidays(db, req.entity_id or (emp.company if emp else "") or "")
        due = hc.due_for(day, day, "S", 3, True, holidays) or day
        for to in _hr_contact_for(db, req.entity_id or (emp.company if emp else "")):
            _fed_bell(db, to, f"{_S2_REF}{req.id}", f"I-9 Section 2 Due {us_date(due)} - {name or 'New Hire'}",
                      f"{name or 'The new hire'} signed Form I-9 Section 1. Examine their original documents and "
                      f"sign Section 2 in Nexus Sign by {us_date(due)} - within 3 business days of their first day.",
                      {"view": "hr", "sub": "hr-esign", "label": "Open Nexus Sign"}, priority=1)
    if emp is not None:
        import hr_checklists
        hr_checklists.refresh_person(db, emp.id)


def section2_owed(db: Session, row) -> Optional[bool]:
    """Does an "I-9 Section 2 Due" bell (ref `fedform-s2:<envelope>`) still
    ask HR for a move? False once Section 2 is signed or the envelope is no
    longer out (everyone signed, voided, declined, expired) or gone; True
    while its HR party has not signed; None when the envelope carries no I-9
    HR party to judge by. bell_checks/federal_forms.py asks it."""
    import bell_settle
    rid = (row.ref_id or "")[len(_S2_REF):] if (row.ref_id or "").startswith(_S2_REF) else ""
    if not rid:
        return None
    req = db.query(HrSignRequest).filter(HrSignRequest.id == rid).first()
    if req is None or (req.status or "") != "pending":
        return False
    for kind, fields in _form_entries(req):
        if kind != "i9":
            continue
        hr_party = _form_party(db, req, fields, "hr")
        if hr_party is None:
            return None
        return (hr_party.status or "") not in bell_settle.PARTY_DONE
    return None


def _decrypted(values: dict, key: str) -> str:
    """One stored value in the clear - a sensitive one through secret_box.
    Only ever called for the bank boxes; the SSN boxes are never read."""
    import secret_box
    raw = str((values or {}).get(key) or "")
    if raw.startswith("enc:"):
        try:
            return secret_box.decrypt(raw[4:]).strip()
        except (ValueError, RuntimeError):
            return ""
    return raw.strip()


def _bank_from_direct_deposit(db: Session, req: HrSignRequest, fields: list, emp: NexusEmployee) -> bool:
    """The signed Direct Deposit Authorization onto Pay & Benefits > Bank
    Accounts, the same shape _profile_from_answers writes. Returns whether
    anything new was added."""
    person = _form_party(db, req, fields, "person")
    if person is None:
        return False
    ids = {str(f.get("formField") or f.get("id", "")): str(f.get("id", "")) for f in fields if isinstance(f, dict)}
    values = person.field_values or {}
    holder = (emp.display_name or f"{emp.first_name} {emp.last_name}").strip()
    bank = [dict(b) for b in (emp.bank or []) if isinstance(b, dict)]
    added = False
    for prefix in ("dd1", "dd2"):
        number = _decrypted(values, ids.get(f"{prefix}_account", ""))
        routing = _decrypted(values, ids.get(f"{prefix}_routing", ""))
        if not number:
            continue
        acc_type = "savings" if _decrypted(values, ids.get(f"{prefix}_type_savings", "")).lower() in (
            "1", "true", "on", "yes", "x", "checked") else "checking"
        acc = {"holder": holder, "bankName": _decrypted(values, ids.get(f"{prefix}_bank", ""))[:120],
               "routingOrIfsc": routing, "number": number, "type": acc_type, "source": "direct_deposit"}
        if prefix == "dd2":
            amount = _decrypted(values, ids.get("dd2_amount", ""))
            percent = _decrypted(values, ids.get("dd2_percent", ""))
            if amount:
                acc["amountPerPay"] = amount
            elif percent:
                acc["percent"] = percent
        import person_secrets
        if person_secrets.bank_add(bank, acc):      # sealed, and never the same account twice
            added = True
    if added:
        emp.bank = bank
    return added


def federal_completed(db: Session, req: HrSignRequest, emp: NexusEmployee) -> None:
    """Everyone signed: the direct deposit onto Pay & Benefits, the payroll
    bells to the Accounting owner (else the HR contact), the Section 2 bell
    settled. Nothing here reads an SSN."""
    import hr_checklists as hc
    name = (emp.display_name or f"{emp.first_name} {emp.last_name}").strip()
    ent = db.query(HrEntity).filter(HrEntity.id == (emp.company or "")).first() if emp.company else None
    owner = (hc.resolve_owner(db, "accounting", emp, hc.role_owners(db, emp.company or ""), ent) or "").lower()
    recipients = [owner] if owner else _hr_contact_for(db, emp.company or "")
    titles = {"w4": "W-4 Signed", "direct_deposit": "Direct Deposit Signed"}
    for kind, fields in _form_entries(req):
        if kind == "direct_deposit":
            _bank_from_direct_deposit(db, req, fields, emp)
        if kind == "i9":
            import bell_settle
            bell_settle.settle(db, ref_id=f"{_S2_REF}{req.id}")   # actioned, off the bar, into Closed
            continue
        label = {"w4": "Form W-4", "direct_deposit": "Direct Deposit Authorization"}.get(kind, kind)
        for to in recipients:
            _fed_bell(db, to, f"{_SIGNED_REF}{req.id}:{kind}", f"{titles.get(kind, label + ' Signed')} - {name}",
                      f"{name} signed their {label}. The sealed form is on their Documents tab and files to their "
                      f"folder; enter it in the payroll provider." + (" The bank account is on Pay & Benefits."
                                                                      if kind == "direct_deposit" else ""),
                      _documents_action(emp))


def on_federal_form_completed(db: Session, req: HrSignRequest) -> None:
    """A form sent by itself from the person record is fully signed."""
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == req.employee_id).first() if req.employee_id else None
    if emp is None:
        return
    federal_completed(db, req, emp)
    import hr_checklists
    hr_checklists.refresh_person(db, emp.id)
