"""Ticket taxonomy admin config (Sep 2026) - SLA target hours per priority and
per-type intake question overrides. Both used to be hardcoded constants
(SLA_TARGET_HOURS / TYPE_FIELDS in frontend/src/tickets/ticketMeta.js,
_SLA_TARGET_HOURS here) that an engineer had to edit and redeploy to change.

Kept out of routers/tickets.py so that file doesn't balloon further - same
reason ticket_notify.py is its own module. Settings live in NexusSetting
(key="ticket_taxonomy_config", JSON value), the same "small admin config"
pattern ticket_notify.py and timeclock.py's auto-lunch rules use.

Overrides only, not a full type catalogue: a type's KEY, icon and color stay
defined in the frontend (ticketMeta.js) - this only overrides label, hint,
whether/where it appears in the intake picker, its intake field list, and
whether it requires approval. Adding a brand-new type (with a new icon) is
still a code change; renaming, reordering, retiring from intake, and fully
managing an existing type's questions is not.

Approval per type (Sep 2026): `types[<key>].requiresApproval` is the admin's
on/off switch for whether a NEW ticket of that type parks for approval before
the desk can work it. It replaces the hardcoded APPROVAL_REQUIRED_TYPES set
that used to live in routers/tickets.py. The switch is read only at the
moment the gate is decided (a ticket is created, or re-typed) and the outcome
is stored on the ticket as approval_status, so flipping it never changes a
ticket that already exists - see requires_approval() below.
"""
import json
import math
import re
from typing import Any

from sqlalchemy.orm import Session

import models

_SETTINGS_KEY = "ticket_taxonomy_config"

# Mirrors the frontend defaults (ticketMeta.js SLA_TARGET_HOURS) - this is
# the fallback when no admin override has ever been saved, and the seed a
# fresh override starts from in the Admin editor.
_DEFAULT_SLA_HOURS = {"urgent": 24, "high": 48, "medium": 72, "low": 168}
# First-response targets (Honest SLA, Oct 2026): hours from creation to the
# first reply the requester can see (ticket_sla.py). Same shape, validation and
# editor as slaTargetHours; mirrored by FIRST_RESPONSE_HOURS in ticketMeta.js.
_DEFAULT_FIRST_RESPONSE_HOURS = {"urgent": 4, "high": 8, "medium": 24, "low": 48}

# The three types that were hardcoded as gated before the switch existed.
# They stay gated until an admin turns them off, so nothing changes on
# deploy. Every other type - including any type key an admin configures that
# is not in this set - defaults to NOT requiring approval.
#
# Why these three: they commit somebody else's money, access or production
# config, so a second person signs off. A bug report or a question commits
# nothing, and gating those would only add a step between a user and help.
DEFAULT_APPROVAL_TYPES = frozenset({"service_request", "change_request", "access_request"})

# A type key as the rest of the ticket module writes them ("access_request").
_TYPE_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")


# "What do you need help with?" - the intake form's second question, driven by
# the department picked above it (Neil, Sep 30: "if the department is IT, the
# options should come up as they relate to IT. If the department is
# construction, the options should come up as they relate to construction and
# maintenance"). It replaced a single list of every External Links app, which
# put a plumbing leak behind a scroll through finance and HR software.
#
# `departments` are matched against the ticket department's NAME, lowercased
# (ticket departments are per-company rows an admin can rename, so a key
# would not survive). A department with no group asks the question as a short
# free-text answer instead. `area` is the service area the topic files under -
# it decides the follow-up questions (Which facility? Which device?) and the
# desk's triage buckets; see service_area_for in routers/tickets.py.
# "Other" is not listed: the form always offers it, with a required short
# answer (max TOPIC_MAX_LEN characters).
TOPIC_MAX_LEN = 50

# Sub-options (Neil, Oct 1 2026): a topic may carry an optional second level,
# asked as "Which one?" once the topic is picked - IT -> Microsoft -> Outlook.
# "We don't want hundreds of options. It should be IT, then what the issue is -
# it should help filter to the exact issue quickly." So a short list, named the
# way END USERS see the thing ("Microsoft 365 means something to us, nothing to
# the end user - they see it as Outlook, Teams, OneDrive"). Optional for the
# requester, and stored on the ticket as typeFields.svc_helpSubtopic.
OPTIONS_MAX = 30

# The Nexus modules, as the left navigation names them (Sidebar.jsx NAV) - the
# Support page's Report a Bug flow is gone, so "Nexus -> which module" is how
# a bug report says where it happened.
NEXUS_MODULES = [
    "Dashboard", "Workday (Time Clock, Time Sheet, Time Off)", "Shifts", "Tasks",
    "Tickets or Support", "Files", "Knowledge Base", "Documents or Nexus Sign",
    "Item Management", "Asset Management", "Accounting", "Investor Relations",
    "People", "Construction", "Operations", "Marketing", "Business Intelligence",
    "Passwords", "Workforce Analytics", "Notifications or Emails", "Settings",
]

DEFAULT_HELP_TOPICS = [
    {"label": "IT Support", "departments": ["it", "it support", "information technology", "technology"],
     "topics": [
         {"name": "Nexus", "area": "tasks", "options": list(NEXUS_MODULES)},
         {"name": "Microsoft (Outlook, Teams, OneDrive)", "area": "email",
          "options": ["Outlook", "Teams", "OneDrive", "SharePoint", "Word", "Excel", "PowerPoint"]},
         {"name": "Sage Intacct", "area": "finance",
          "options": ["General Ledger", "Accounts Payable", "Accounts Receivable", "Cash Management",
                      "Purchasing", "Order Entry", "Projects", "Fixed Assets", "Reporting"]},
         {"name": "Egnyte", "area": "files"},
         {"name": "Cubby", "area": "storageops"},
         {"name": "Login or Password", "area": "email",
          "options": ["Computer", "Microsoft (Outlook, Teams)", "Nexus", "Sage Intacct", "Egnyte", "Cubby"]},
         {"name": "Access to a Nexus Module", "area": "tasks", "options": list(NEXUS_MODULES)},
         {"name": "Computer or Laptop", "area": "hardware"},
         {"name": "Printer or Scanner", "area": "hardware"},
         {"name": "Phone", "area": "collab"},
         {"name": "Internet or Wi-Fi", "area": "network"},
         # Two different things (Neil, Oct 1) - used to be one topic.
         {"name": "Cameras", "area": "security"},
         {"name": "Gate Access", "area": "security"},
     ]},
    {"label": "Construction & Maintenance",
     "departments": ["construction", "maintenance", "construction & maintenance",
                     "construction and maintenance", "facilities", "facility maintenance"],
     "topics": [{"name": n, "area": "facilities"} for n in (
         "Lights or Electrical", "Plumbing or Water Leak", "Heating or Cooling (HVAC)",
         "Doors, Gates or Locks", "Roof or Ceiling Leak", "Building Damage or Repair",
         "Parking Lot or Paving", "Landscaping or Snow Removal", "Pest Control",
         "Cleaning", "Signs",
         # Walkthrough findings that had no home (Neil, 10/05: "it needs to
         # get painted... broken handrail... the flooring is coming up").
         "Painting", "Flooring or Tile", "Appliances", "Railings or Stairs",
     )]},
    {"label": "Admin", "departments": ["admin", "administration", "office admin"],
     "topics": [{"name": n, "area": "general"} for n in (
         "Office Supplies", "Mail or Deliveries", "Office Space or Furniture",
         "Company Documents or Forms", "Travel", "Vendors or Contracts",
     )]},
    {"label": "Operations", "departments": ["operations", "ops", "storage operations"],
     "topics": [
         {"name": "Tenant or Unit Issue", "area": "storageops"},
         {"name": "Move-In or Move-Out", "area": "storageops"},
         {"name": "Rates or Pricing", "area": "storageops"},
         {"name": "Gate Codes", "area": "security"},
         {"name": "Site Supplies", "area": "general"},
     ]},
]

# helpTopics saved before sub-options existed (version 1) are upgraded on read,
# once, without clobbering what an admin chose: only the two default topics
# Neil renamed/split change name, topics that never had a sub-option list get
# the default one (matched by name), and a group that is a default group's
# (shares a department name) gains the topics added in version 2 if missing.
# Everything else - order, removals, custom topics, areas - is kept as saved.
# Version 3 (Oct 2026) only adds the four maintenance topics below - a config
# already at version 2 gets those and nothing else re-applied.
HELP_TOPICS_VERSION = 3
_LEGACY_TOPIC_NAMES = {
    "microsoft 365 (outlook, teams, onedrive)": ["Microsoft (Outlook, Teams, OneDrive)"],
    "cameras or gate access": ["Cameras", "Gate Access"],
}
_ADDED_IN_V2 = {"access to a nexus module"}
_ADDED_IN_V3 = {"painting", "flooring or tile", "appliances", "railings or stairs"}


def _default_topic(name: str) -> dict | None:
    key = (name or "").strip().lower()
    for g in DEFAULT_HELP_TOPICS:
        for tp in g["topics"]:
            if tp["name"].lower() == key:
                return tp
    return None


def _upgrade_help_topics(groups: list, from_version: int = 1) -> list:
    """v1 -> v2 renames/options/new topic as before; anything below v3 also
    gains the four maintenance topics - and ONLY that, so a v2 admin who
    removed a topic's sub-options does not get them put back."""
    added = (_ADDED_IN_V2 if from_version < 2 else set()) | (_ADDED_IN_V3 if from_version < 3 else set())
    out = []
    for g in groups:
        if not isinstance(g, dict):
            continue
        topics = []
        for tp in g.get("topics") or []:
            if not isinstance(tp, dict):
                continue
            if from_version >= 2:
                topics.append(tp)
                continue
            renamed = _LEGACY_TOPIC_NAMES.get(str(tp.get("name") or "").strip().lower())
            for name in renamed or [tp.get("name")]:
                nt = {**tp, "name": name}
                if "options" not in nt:
                    d = _default_topic(name)
                    if d and d.get("options"):
                        nt["options"] = list(d["options"])
                topics.append(nt)
        depts = {str(d).strip().lower() for d in (g.get("departments") or [])}
        have = {str(tp.get("name") or "").strip().lower() for tp in topics}
        for dg in DEFAULT_HELP_TOPICS:
            if depts & set(dg["departments"]):
                for d in dg["topics"]:
                    if d["name"].lower() in added and d["name"].lower() not in have:
                        topics.append(json.loads(json.dumps(d)))
        out.append({**g, "topics": topics})
    return out


# The five ticket types (Pranshu, Oct 1 2026) - the only ones Settings lists
# and the only ones intake can switch on. Mirrors TICKET_TYPE_KEYS in
# frontend/src/tickets/ticketMeta.js. Tickets already raised as a retired type
# (service_request, change_request, task, question, request) keep it.
TICKET_TYPES = ("incident", "bug", "feature_request", "access_request", "other")


def _clean_type_order(order: Any):
    """The intake order as saved: only the five, each once. None = default."""
    if order is None:
        return None
    if not isinstance(order, list):
        raise TaxonomyError("typeOrder must be a list.")
    out = []
    for k in order:
        k = str(k or "").strip()
        if k in TICKET_TYPES and k not in out:
            out.append(k)
    if not out:
        raise TaxonomyError("Keep at least one ticket type on for Submit a Ticket.")
    return out


class TaxonomyError(ValueError):
    """A save patch the server refuses - the router turns it into a 400."""


class SlaHoursError(TaxonomyError):
    """An SLA target that is not a positive number of hours - a 422 (the
    router). Stored, it would 500 every ticket create (timedelta of junk)."""


PRIORITIES = ("urgent", "high", "medium", "low")
# A year. Anything longer is a typo, and an absurd value overflows the date
# math every create does with it.
SLA_HOURS_MAX = 24 * 365


def _sla_value(key: str, value: Any, what: str = "SLA target"):
    """(hours, None) for a usable SLA target, else (None, why not)."""
    if isinstance(value, bool):
        return None, f"The {what} for {key} must be a number of hours."
    try:
        hours = float(value)
    except (TypeError, ValueError):
        return None, f"The {what} for {key} must be a number of hours."
    if not math.isfinite(hours) or hours <= 0:
        return None, f"The {what} for {key} must be more than 0 hours."
    if hours > SLA_HOURS_MAX:
        return None, f"The {what} for {key} can be at most {SLA_HOURS_MAX:,} hours (one year)."
    return (int(hours) if hours.is_integer() else hours), None


def _valid_stored_sla(stored: Any) -> dict:
    """The stored targets that are usable - an unknown key or a bad value
    saved before validation existed is dropped (the default fills in)."""
    out = {}
    for key, value in (stored if isinstance(stored, dict) else {}).items():
        hours, _ = _sla_value(key, value) if key in PRIORITIES else (None, "")
        if hours is not None:
            out[key] = hours
    return out


def _clean_sla_hours(patch: Any, stored: Any = None, field: str = "slaTargetHours",
                     what: str = "SLA target") -> dict:
    """The caller's SLA targets. A value they are CHANGING must be a positive
    number of hours (422 otherwise). Unknown priorities are dropped, and so is
    a bad value sent back exactly as it was stored - the editor sends the whole
    object, so one old bad value must not block every later save. Also cleans
    firstResponseHours (`field` / `what` name it in the error)."""
    if not isinstance(patch, dict):
        raise SlaHoursError(f"{field} must be an object keyed by priority.")
    stored = stored if isinstance(stored, dict) else {}
    out = {}
    for key, value in patch.items():
        if key not in PRIORITIES:
            continue
        hours, problem = _sla_value(key, value, what)
        if hours is None:
            if key in stored and stored[key] == value:
                continue
            raise SlaHoursError(problem)
        out[key] = hours
    return out


# Types tickets were raised as before the five (Oct 1 2026) - every ticket
# screen still labels them (ticketMeta.js TICKET_TYPE_META), so the desk may
# still file or re-type one. "request" is the historic default.
LEGACY_TYPES = ("request", "service_request", "change_request", "task", "question")


def valid_type(db: Session, key: str) -> bool:
    """Is this a ticket type the desk knows - one of the five, a retired one
    the screens still label, or a type an admin has configured?
    create_ticket refuses anything else."""
    key = (key or "").strip()
    return key in TICKET_TYPES or key in LEGACY_TYPES or key in get_config(db)["types"]


_DEFAULTS = {
    "slaTargetHours": _DEFAULT_SLA_HOURS,
    "firstResponseHours": _DEFAULT_FIRST_RESPONSE_HOURS,
    # Every type key is absent by default - frontend falls back to its own
    # compiled-in TICKET_TYPE_META/TYPE_FIELDS/TICKET_TYPE_ORDER until an
    # admin actually edits a type, at which point that type's key gets an
    # entry here: { label?, hint?, fields?, requiresApproval? }. typeOrder, if
    # present, fully replaces the intake picker's order/membership.
    # (get_config always fills requiresApproval in for DEFAULT_APPROVAL_TYPES,
    # so those three keys are present in what it returns.)
    "types": {},
    "typeOrder": None,
    # Company field on intake (Sep 19, Pranshu: "End user don't have the
    # ability to choose company but here it is showing the ticket is raised
    # for GGcon company - this is an issue... admin have the control to turn
    # on/off the company field for end user"). Off by default - a requester's
    # ticket is silently filed under their own People-record company, same as
    # before this setting existed (see company_for in routers/tickets.py).
    # When enabled, `companyIds` is the admin-picked subset an end user may
    # choose from at intake - an empty list with enabled=True offers nothing
    # (same "nothing to choose from" fallback the department/application
    # pickers already use), not "every company".
    "companyField": {"enabled": False, "companyIds": []},
    # See DEFAULT_HELP_TOPICS. Replaced wholesale by a saved list.
    "helpTopics": DEFAULT_HELP_TOPICS,
    "helpTopicsVersion": HELP_TOPICS_VERSION,
}


def _fill_approval_defaults(types: dict) -> None:
    """Makes `requiresApproval` explicit for the default-gated types that have
    no saved choice yet, so the Admin editor (and every ticket screen) reads
    the effective value straight off the config instead of re-deriving the
    default. Any other type without the flag is simply not gated."""
    for key in DEFAULT_APPROVAL_TYPES:
        entry = types.setdefault(key, {})
        if not isinstance(entry.get("requiresApproval"), bool):
            entry["requiresApproval"] = True


def _validate_types_patch(types: Any) -> None:
    if not isinstance(types, dict):
        raise TaxonomyError("types must be an object keyed by ticket type.")
    for key, entry in types.items():
        if not isinstance(key, str) or not _TYPE_KEY_RE.match(key):
            raise TaxonomyError(f"Invalid ticket type key: {key!r}.")
        if not isinstance(entry, dict):
            raise TaxonomyError(f"Settings for ticket type {key!r} must be an object.")
        if "requiresApproval" in entry and not isinstance(entry["requiresApproval"], bool):
            raise TaxonomyError(f"requiresApproval for ticket type {key!r} must be true or false.")


def _clean_options(topic: str, options: Any) -> list:
    """A topic's "Which one?" list: trimmed, blanks and repeats dropped."""
    if options is None:
        return []
    if not isinstance(options, list):
        raise TaxonomyError(f"The sub-options of {topic!r} must be a list.")
    out, seen = [], set()
    for o in options:
        name = str(o or "").strip()
        if not name or name.lower() in seen:
            continue
        if len(name) > TOPIC_MAX_LEN:
            raise TaxonomyError(f"Sub-option {name!r} is too long ({TOPIC_MAX_LEN} characters max).")
        seen.add(name.lower())
        out.append(name)
    if len(out) > OPTIONS_MAX:
        raise TaxonomyError(f"{topic!r} has too many sub-options ({OPTIONS_MAX} max) - keep the list short.")
    return out


# A topic's extra questions (Pranshu, Oct 1 2026): "Which facility?", "Which
# camera or gate?" - added, edited and removed per topic in Help Topics. A
# topic without `questions` asks its service area's compiled-in questions (the
# frontend's SERVICE_FIELDS); with it, exactly these (an empty list = none).
# Answers are stored on the ticket's typeFields under each `svc_` key.
QUESTIONS_MAX = 6
QUESTION_LABEL_MAX = 120
QUESTION_KINDS = {"text", "textarea", "select", "site", "number", "date"}
_KEY_RE = re.compile(r"^svc_[A-Za-z0-9_]{1,40}$")
_RESERVED_KEYS = {"svc_helpSubtopic"}


def _question_key(label: str, taken: set) -> str:
    words = re.findall(r"[A-Za-z0-9]+", label) or ["question"]
    base = "svc_" + words[0].lower() + "".join(w.capitalize() for w in words[1:])
    base = base[:44]
    key, i = base, 2
    while key in taken or key in _RESERVED_KEYS:
        key, i = f"{base}{i}", i + 1
    return key


def _clean_questions(topic: str, questions: Any) -> list:
    """A topic's extra questions, each {key, label, type, req, options?, types?}."""
    if not isinstance(questions, list):
        raise TaxonomyError(f"The questions of {topic!r} must be a list.")
    out, taken = [], set()
    for q in questions:
        if not isinstance(q, dict):
            raise TaxonomyError(f"Each question of {topic!r} must be an object.")
        label = str(q.get("label") or "").strip()
        if not label:
            continue
        if len(label) > QUESTION_LABEL_MAX:
            raise TaxonomyError(f"The question {label[:40]!r}... is too long ({QUESTION_LABEL_MAX} characters max).")
        kind = str(q.get("type") or "text").strip().lower()
        if kind not in QUESTION_KINDS:
            raise TaxonomyError(f"{label!r} has an unknown answer type {kind!r}.")
        key = str(q.get("key") or "").strip()
        if not _KEY_RE.match(key) or key in taken or key in _RESERVED_KEYS:
            key = _question_key(label, taken)
        taken.add(key)
        clean = {"key": key, "label": label, "type": kind, "req": bool(q.get("req"))}
        if kind == "select":
            options = _clean_options(label, q.get("options") or [])
            if not options:
                raise TaxonomyError(f"The dropdown {label!r} needs at least one choice.")
            clean["options"] = options
        types = q.get("types")
        if isinstance(types, list):
            kept = [str(t).strip() for t in types if str(t).strip()][:20]
            if kept:
                clean["types"] = kept
        placeholder = str(q.get("placeholder") or "").strip()
        if placeholder:
            clean["placeholder"] = placeholder[:QUESTION_LABEL_MAX]
        out.append(clean)
    if len(out) > QUESTIONS_MAX:
        raise TaxonomyError(f"{topic!r} has too many questions ({QUESTIONS_MAX} max) - keep it quick to fill in.")
    return out


def question_label(db: Session, key: str) -> str:
    """The label an admin gave a topic question, for the activity feed; "" if none."""
    for g in get_config(db).get("helpTopics") or []:
        for tp in g.get("topics") or []:
            for q in tp.get("questions") or []:
                if q.get("key") == key:
                    return q.get("label") or ""
    return ""


# Default assignee per help topic (Oct 2026, ticket_auto_assign.py): a new
# ticket about this topic that nobody assigned goes straight to this person.
# Help topics are shared by every company with a department of that name, so
# the person is chosen PER COMPANY: {HrEntity.id: email}. Who may be named
# (an active desk agent of that company) and who may change which company's
# entry (the company wall) is checked in routers/tickets.py, which knows the
# caller; here the shape is cleaned only.
def _clean_default_assignees(topic: str, value: Any) -> dict:
    if value in (None, ""):
        return {}
    if not isinstance(value, dict):
        raise TaxonomyError(f"The default assignees of {topic!r} must be an object keyed by company.")
    out = {}
    for company_id, email in value.items():
        cid = str(company_id or "").strip()
        em = str(email or "").strip().lower()
        if cid and em:
            out[cid] = em
    return out


def topic_entry(db: Session, name: str, dept_name: str = "") -> dict | None:
    """The curated help topic `name` (a ticket's `application`) in the group
    of the ticket's department (topics are listed per department name, and
    two departments may share a topic name). With a department, ONLY that
    department's group counts - a topic of the same name under another
    department is not this ticket's, and its default assignee must not be
    borrowed. Without one, the first topic of that name. None when `name` is
    not a curated topic (an External Links app or a typed "Other" answer)."""
    key = (name or "").strip().lower()
    if not key:
        return None
    dept = (dept_name or "").strip().lower()
    for g in get_config(db).get("helpTopics") or []:
        if dept and dept not in (g.get("departments") or []):
            continue
        for tp in g.get("topics") or []:
            if (tp.get("name") or "").strip().lower() == key:
                return tp
    return None


def _norm_depts(group: dict) -> set:
    return {str(d).strip().lower() for d in ((group or {}).get("departments") or []) if str(d).strip()}


def _norm_name(topic: dict) -> str:
    return str((topic or {}).get("name") or "").strip().lower()


def match_stored_topics(stored: list, incoming: list, renames: bool = True) -> dict:
    """{(group index, topic index) in `incoming`: the stored topic it is} -
    how a save of the help topics finds what each topic carried before, for
    the things the saving screen does not send (another company's default
    assignees, which it was never shown) or may not send (intake questions).

    A stored topic is matched at most once, in three passes:
      1. same departments, same name;
      2. same name in a stored group sharing a department - the Help Topics
         screen saves one group per CURRENT department name and re-sends the
         rest as "orphan" groups with those names filtered out, so a group's
         department list changes on a save without anything being renamed;
      3. a rename: an incoming topic still unmatched takes the unmatched
         stored topic at the same position of a group sharing a department,
         else the first unmatched one there. Off with renames=False (a
         brand-new topic would otherwise inherit a removed one's things).
    A stored topic nothing matches was removed."""
    stored = [g for g in (stored or []) if isinstance(g, dict)]
    flat = [(gi, ti, _norm_depts(g), _norm_name(tp), tp)
            for gi, g in enumerate(stored) for ti, tp in enumerate(g.get("topics") or []) if isinstance(tp, dict)]
    used: set = set()
    out: dict = {}
    todo = [(gi, ti, _norm_depts(g), _norm_name(tp))
            for gi, g in enumerate(incoming or []) if isinstance(g, dict)
            for ti, tp in enumerate(g.get("topics") or []) if isinstance(tp, dict) and _norm_name(tp)]

    def take(key, pred):
        for s_gi, s_ti, s_depts, s_name, tp in flat:
            if (s_gi, s_ti) not in used and pred(s_ti, s_depts, s_name):
                used.add((s_gi, s_ti))
                out[key] = tp
                return True
        return False

    for gi, ti, depts, name in todo:
        take((gi, ti), lambda _i, d, n, depts=depts, name=name: d == depts and n == name)
    for gi, ti, depts, name in todo:
        if (gi, ti) not in out:
            take((gi, ti), lambda _i, d, n, depts=depts, name=name: bool(d & depts) and n == name)
    for gi, ti, depts, name in (todo if renames else []):
        if (gi, ti) not in out:
            if not take((gi, ti), lambda i, d, n, depts=depts, ti=ti: bool(d & depts) and i == ti):
                take((gi, ti), lambda _i, d, n, depts=depts: bool(d & depts))
    return out


def _clean_help_topics(groups: Any) -> list:
    if not isinstance(groups, list):
        raise TaxonomyError("helpTopics must be a list.")
    out = []
    for g in groups:
        if not isinstance(g, dict):
            raise TaxonomyError("Each help-topic group must be an object.")
        depts = [str(d).strip().lower() for d in (g.get("departments") or []) if str(d).strip()]
        topics = []
        for tp in g.get("topics") or []:
            name = str((tp or {}).get("name") or "").strip() if isinstance(tp, dict) else ""
            if not name:
                continue
            if len(name) > TOPIC_MAX_LEN:
                raise TaxonomyError(f"Help topic {name!r} is too long ({TOPIC_MAX_LEN} characters max).")
            topic = {"name": name, "area": str(tp.get("area") or "general").strip().lower()}
            options = _clean_options(name, tp.get("options"))
            if options:
                topic["options"] = options
            if "questions" in tp and tp["questions"] is not None:
                topic["questions"] = _clean_questions(name, tp["questions"])
            defaults = _clean_default_assignees(name, tp.get("defaultAssignees"))
            if defaults:
                topic["defaultAssignees"] = defaults
            topics.append(topic)
        out.append({"label": str(g.get("label") or "").strip(), "departments": depts, "topics": topics})
    return out


def merge_help_topics(stored: list, groups: Any) -> list:
    """`stored` with only the departments `groups` name changed: the
    `helpTopicsFor` patch, one group per department, each the shape of a
    `helpTopics` group. A stored group shared by several department names
    keeps its topics for the names not being saved. No topics = the
    department has no list. Everything else stays exactly as stored, so two
    people saving different departments never undo each other."""
    cleaned = _clean_help_topics(groups)
    named = [d for g in cleaned for d in g["departments"]]
    if not all(g["departments"] for g in cleaned) or len(named) != len(set(named)):
        raise TaxonomyError("Each help-topic group must name its department, once.")
    _keep_questions(stored, cleaned)
    out, todo = [], list(cleaned)
    for g in stored or []:
        depts = _norm_depts(g)
        for new in [n for n in todo if depts & set(n["departments"])]:   # in its old place
            todo.remove(new)
            out.append(new)
        rest = [d for d in g.get("departments") or [] if str(d).strip().lower() not in named]
        if rest or not depts:
            out.append({**g, "departments": rest})
    return [g for g in out + todo if g not in cleaned or g["topics"]]


def _keep_questions(stored: list, cleaned: list) -> None:
    """A topic saved without its intake questions keeps the ones it had - a
    screen that does not edit questions must not wipe them (an explicit empty
    list still clears them)."""
    for (gi, ti), before in match_stored_topics(stored, cleaned, renames=False).items():
        tp = cleaned[gi]["topics"][ti]
        if "questions" not in tp and isinstance(before.get("questions"), list):
            tp["questions"] = before["questions"]


def topic_area(db: Session, name: str) -> str:
    """The service area of a curated help topic, or "" when `name` is not one
    (an External Links app, or an "Other" answer typed by the requester)."""
    key = (name or "").strip().lower()
    if not key:
        return ""
    for g in get_config(db).get("helpTopics") or []:
        for tp in g.get("topics") or []:
            if (tp.get("name") or "").strip().lower() == key:
                return tp.get("area") or "general"
    # A ticket filed under a topic name from before the Oct 1 rename/split
    # still files under the area that topic had.
    for legacy in _LEGACY_TOPIC_NAMES.get(key, []):
        area = topic_area(db, legacy)
        if area:
            return area
    return ""


def get_config(db: Session) -> dict:
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == _SETTINGS_KEY).first()
    if not row or not row.value:
        merged = json.loads(json.dumps(_DEFAULTS))
        _fill_approval_defaults(merged["types"])
        return merged
    try:
        cfg = json.loads(row.value)
    except (TypeError, ValueError):
        cfg = {}
    merged = json.loads(json.dumps(_DEFAULTS))
    merged["slaTargetHours"] = {**_DEFAULT_SLA_HOURS, **(cfg.get("slaTargetHours") or {})}
    merged["firstResponseHours"] = {**_DEFAULT_FIRST_RESPONSE_HOURS, **(cfg.get("firstResponseHours") or {})}
    merged["types"] = {k: dict(v) for k, v in (cfg.get("types") or {}).items() if isinstance(v, dict)}
    _fill_approval_defaults(merged["types"])
    if isinstance(cfg.get("typeOrder"), list):
        # An order saved before Oct 1 may name a retired type - read only the
        # five back; none of them left means the default order.
        kept = [k for i, k in enumerate(cfg["typeOrder"]) if k in TICKET_TYPES and k not in cfg["typeOrder"][:i]]
        merged["typeOrder"] = kept or None
    if isinstance(cfg.get("helpTopics"), list):
        merged["helpTopics"] = cfg["helpTopics"]
        saved_v = cfg.get("helpTopicsVersion") if isinstance(cfg.get("helpTopicsVersion"), int) else 1
        if saved_v < HELP_TOPICS_VERSION:
            merged["helpTopics"] = _upgrade_help_topics(cfg["helpTopics"], saved_v)
    cf = cfg.get("companyField") or {}
    merged["companyField"] = {
        "enabled": bool(cf.get("enabled")),
        "companyIds": [c for c in (cf.get("companyIds") or []) if isinstance(c, str) and c],
    }
    return merged


def lock(db: Session):
    """Take the settings row lock before reading for a save
    (scoped_settings.lock_row), so an overlapping save is never lost."""
    import scoped_settings
    return scoped_settings.lock_row(db, _SETTINGS_KEY)


def save_config(db: Session, patch: dict, actor_email: str) -> dict:
    """Merge a PATCH into the stored config. `helpTopics` replaces every
    department's list; `helpTopicsFor` changes only the departments it names
    (merge_help_topics)."""
    if not isinstance(patch, dict):
        raise TaxonomyError("Settings must be an object.")
    if "helpTopics" in patch and "helpTopicsFor" in patch:
        raise TaxonomyError("Send helpTopics or helpTopicsFor, not both.")
    lock(db)
    if "types" in patch:
        _validate_types_patch(patch["types"])
    merged = get_config(db)
    stored_sla = merged["slaTargetHours"]
    merged["slaTargetHours"] = {**_DEFAULT_SLA_HOURS, **_valid_stored_sla(stored_sla)}
    if "slaTargetHours" in patch:
        merged["slaTargetHours"].update(_clean_sla_hours(patch["slaTargetHours"], stored_sla))
    stored_fr = merged["firstResponseHours"]
    merged["firstResponseHours"] = {**_DEFAULT_FIRST_RESPONSE_HOURS, **_valid_stored_sla(stored_fr)}
    if "firstResponseHours" in patch:
        merged["firstResponseHours"].update(_clean_sla_hours(patch["firstResponseHours"], stored_fr,
                                                             "firstResponseHours", "first response target"))
    if "types" in patch:
        # Per-type entries replace wholesale (the editor always sends a type's
        # full entry). A default-gated type whose entry arrives without the
        # flag keeps its default (True) rather than silently losing its gate.
        merged["types"] = {**merged["types"], **{k: dict(v) for k, v in patch["types"].items()}}
        _fill_approval_defaults(merged["types"])
    if "typeOrder" in patch:
        merged["typeOrder"] = _clean_type_order(patch["typeOrder"])
    if "helpTopics" in patch:
        cleaned = _clean_help_topics(patch["helpTopics"])
        _keep_questions(merged["helpTopics"], cleaned)
        merged["helpTopics"] = cleaned
    if "helpTopicsFor" in patch:
        merged["helpTopics"] = merge_help_topics(merged["helpTopics"], patch["helpTopicsFor"])
    if "companyField" in patch and isinstance(patch["companyField"], dict):
        incoming = patch["companyField"]
        merged["companyField"] = {
            "enabled": bool(incoming.get("enabled", merged["companyField"]["enabled"])),
            "companyIds": [c for c in (incoming.get("companyIds", merged["companyField"]["companyIds"]) or [])
                           if isinstance(c, str) and c],
        }
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == _SETTINGS_KEY).first()
    if not row:
        row = models.NexusSetting(key=_SETTINGS_KEY)
        db.add(row)
    row.value = json.dumps(merged)
    row.updated_by = actor_email
    from datetime import datetime, timezone
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return merged


def _hours_for(hours: dict, defaults: dict, priority: str) -> float:
    # A value saved before save_config validated it must not 500 the create.
    for value in (hours.get(priority), hours.get("medium"), defaults.get(priority)):
        try:
            h = float(value)
        except (TypeError, ValueError):
            continue
        if math.isfinite(h) and 0 < h <= SLA_HOURS_MAX:
            return h
    return defaults["medium"]


def sla_hours(db: Session, priority: str) -> float:
    """The authoritative SLA target hours for a priority - used by
    _sla_due_from_priority in routers/tickets.py so a saved admin override
    takes effect immediately, server-side, without a redeploy."""
    return _hours_for(get_config(db)["slaTargetHours"], _DEFAULT_SLA_HOURS, priority)


def first_response_hours(db: Session, priority: str) -> float:
    """The authoritative first-response target hours for a priority
    (ticket_sla.targets) - same fallbacks as sla_hours."""
    return _hours_for(get_config(db)["firstResponseHours"], _DEFAULT_FIRST_RESPONSE_HOURS, priority)


def sla_targets(db: Session, priority: str) -> tuple:
    """(resolution hours, first-response hours) from ONE config read."""
    cfg = get_config(db)
    return (_hours_for(cfg["slaTargetHours"], _DEFAULT_SLA_HOURS, priority),
            _hours_for(cfg["firstResponseHours"], _DEFAULT_FIRST_RESPONSE_HOURS, priority))


def company_field(db: Session) -> dict:
    """The authoritative company-field intake setting - used by create_ticket
    and update_ticket in routers/tickets.py to decide whether a plain
    requester's own company_id choice is honoured, same never-trust-the-UI-
    alone posture as every other permission check in that file."""
    return get_config(db)["companyField"]


def requires_approval(db: Session, type_: str) -> bool:
    """Whether a ticket of this type, created (or re-typed) NOW, parks for
    approval. The authoritative read for create_ticket / update_ticket in
    routers/tickets.py, through the same get_config path sla_hours and
    company_field use, so a saved switch takes effect on the next ticket with
    no redeploy.

    Only ever consulted at the moment the gate is decided. The outcome is
    stored on the ticket (approval_status), so turning the switch on or off
    later never re-gates, releases or otherwise changes an existing ticket."""
    key = (type_ or "").strip()
    entry = get_config(db)["types"].get(key)
    flag = entry.get("requiresApproval") if isinstance(entry, dict) else None
    if isinstance(flag, bool):
        return flag
    return key in DEFAULT_APPROVAL_TYPES
