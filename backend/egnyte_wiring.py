"""Egnyte wiring registry - the UI-editable layer between Nexus surfaces and
Egnyte folders (Neil, Aug 6 call).

A "slot" is a named place in Nexus that reads or writes Egnyte: the property
documents panel, a person's documents folder, the construction upload root.
KNOWN_SLOTS below is the single registry of slots code actually consumes -
the Wiring tab renders exactly this list, so a slot nobody consumes cannot be
configured and silently do nothing.

Resolution order for every slot, strongest first:
  1. an EgnyteWiring row with a matching non-empty scope_id (per-person /
     per-property override) - wins outright, used verbatim;
  2. the slot's default row (scope_id='') - a path template;
  3. the legacy env var(s) the slot replaced (so existing deployments keep
     behaving until someone edits the wiring in the UI);
  4. the hardcoded default.

Templates carry placeholders filled from the record being resolved:
  {entity}   - legal entity/company folder name (HrEntity.name)
  {bucket}   - "Contractors" or "Employees" (from employment_type)
  {person}   - the person's display name
  {email}    - the person's work email
  {property} - the property/site name
Person folders in the tenant carry suffixes Nexus doesn't know ("Aarav Mehta
- 1982"), so after filling a person template the LAST segment is matched
against the real children of its parent folder (exact, then prefix, then
substring - same philosophy as services/egnyte.py property resolution).
"""
import os
import re
import time

from database import SessionLocal
import cache

# ── slot registry ────────────────────────────────────────────────────────────
# `kind`: 'path' = one folder/template; 'csv' = comma-separated list of paths.
# `env`: legacy env vars consulted (in order) when no wiring row exists.
KNOWN_SLOTS = [
    {
        "slot": "people.person-folder",
        "group": "People documents",
        "label": "Person folder (HR view)",
        "description": "The person's whole Egnyte folder, shown on the HR person card. "
                       "Includes every subfolder (Confidential too), so this surface stays HR-only.",
        "kind": "path",
        "placeholders": ["entity", "bucket", "person", "email"],
        "env": [],
        "default": "/Shared/#Entities/{entity}/Human Resources/{bucket}/{person}",
        "overrides": "person",
    },
    {
        "slot": "people.person-subfolders",
        "group": "People documents",
        "label": "A new person's subfolders",
        "description": "The subfolders every new person folder is made with, in order (Pranshu, "
                       "12/09/2026). A folder already there counts whatever its number, case or a "
                       "plural s, so no twin is made beside it. What Nexus files goes into these by "
                       "name: Employment Documents (offer letter, hiring packet, letters), Paystubs & "
                       "Compensation, Timesheets & Attendance, Internal & Confidential.",
        "kind": "csv",
        "placeholders": [],
        "env": [],
        "default": ("1. Employment Documents,2. Paystubs & Compensation,3. Timesheets & Attendance,"
                    "4. Performance Reviews,5. Training & Certificates,6. Internal & Confidential"),
        "overrides": None,
    },
    {
        "slot": "people.my-documents-excluded-subfolder-names",
        "group": "People documents",
        "label": "My Documents hidden folders",
        "description": "What a person sees under My HR - My Documents is their WHOLE person folder "
                       "(same folder as the HR card) with these subfolder names left out - so the "
                       "Confidential folder (Aadhaar/PAN) never shows to the employee. Add a new "
                       "company's name here when their filer uses a different name for it - no code "
                       "change needed.",
        "kind": "csv",
        "placeholders": [],
        "env": [],
        "default": "Confidential,Internal & Confidential",
        "overrides": None,
    },
    {
        "slot": "property.roots",
        "group": "Property / Asset Management",
        "label": "Property search roots",
        "description": "Where a property's folder is looked for, in priority order. "
                       "First root that contains a matching folder wins.",
        "kind": "csv",
        "placeholders": [],
        "env": ["EGNYTE_PROPERTIES_ROOTS", "EGNYTE_PROPERTIES_ROOT"],
        "default": "/Shared/#Entities,/Shared/--Asset Management",
        "overrides": None,
    },
    {
        "slot": "property.plans-subfolders",
        "group": "Property / Asset Management",
        "label": "Plans subfolder names",
        "description": "Subfolder names (in order) that hold a property's documents/plans. "
                       "The first name that actually exists inside the property folder wins.",
        "kind": "csv",
        "placeholders": [],
        "env": ["EGNYTE_PLANS_SUBFOLDER"],
        "default": "Property Plans and Maps,Properties",
        "overrides": None,
    },
    {
        "slot": "property.create-root",
        "group": "Property / Asset Management",
        "label": "New property folders go under",
        "description": "Where the Create Folder flow makes a folder for a property that has none. "
                       "Deliberately not the entity register.",
        "kind": "path",
        "placeholders": [],
        "env": ["EGNYTE_CREATE_ROOT"],
        "default": "/Shared/--Asset Management",
        "overrides": None,
    },
    {
        "slot": "construction.root",
        "group": "Construction",
        "label": "Construction fallback root",
        "description": "Where a construction project's daily-log media lands when the project "
                       "has no linked property, or its property has no Egnyte folder. The project "
                       "name is appended. A job with a property files under the property's own "
                       "folder, in Construction/<job>.",
        "kind": "path",
        "placeholders": [],
        "env": ["EGNYTE_CONSTRUCTION_ROOT"],
        "default": "/Shared/--Asset Management",
        "overrides": None,
    },
    {
        "slot": "esign.work-subfolder",
        "group": "E-Sign",
        "label": "Nexus Sign filing subfolder",
        "description": "Subfolder of the REQUESTER's own work folder where a fully executed "
                       "document is filed automatically, so nobody downloads it from email and "
                       "re-uploads it by hand. Created on first use. Blank files straight into "
                       "the work folder itself.",
        "kind": "path",
        "placeholders": [],
        "env": [],
        "default": "Nexus Sign Documents",
        "overrides": None,
    },
    {
        "slot": "esign.default-folder",
        "group": "E-Sign",
        "label": "Default sealed-document folder",
        "description": "Pre-fills the 'Signed document location - Egnyte' field on new e-sign "
                       "templates. Each template can still be pointed elsewhere.",
        "kind": "path",
        "placeholders": [],
        "env": [],
        "default": "",
        "overrides": None,
    },
    {
        "slot": "timesheet.signed-subfolder",
        "group": "E-Sign",
        "label": "Signed time sheets subfolder",
        "description": "Subfolder names (in order) of the EMPLOYEE's person folder where their signed "
                       "time sheet is filed when they sign it (Neil, Oct 16) - never the approving "
                       "manager's folder. The first name that already exists wins; when none does, "
                       "the first name is created (Neil, Oct 20: Timesheets & Attendance).",
        "kind": "csv",
        "placeholders": [],
        "env": [],
        "default": "Timesheets & Attendance,Timesheets",
        "overrides": None,
    },
    {
        "slot": "documents.import-roots",
        "group": "Documents",
        "label": "Import from Egnyte roots",
        "description": "The only folders the Documents and E-Sign 'Import from Egnyte' picker "
                       "can browse or read, with everything beneath them. It reads with the "
                       "service account, so anything outside these is off limits to it.",
        "kind": "csv",
        "placeholders": [],
        "env": ["EGNYTE_IMPORT_ROOTS"],
        "default": "/Shared",
        "overrides": None,
    },
]

_SLOT_IDS = {s["slot"] for s in KNOWN_SLOTS}
_SLOTS_BY_ID = {s["slot"]: s for s in KNOWN_SLOTS}



def known_slot(slot: str) -> dict | None:
    return _SLOTS_BY_ID.get(slot)


# ── cached row access ────────────────────────────────────────────────────────
# One cache entry holds the WHOLE table as {(slot, scope_id): path} - it is a
# handful of rows, and loading it all means every resolution in the TTL window
# is a dict lookup. Invalidated on write via cache._WATCHED ("EgnyteWiring").

_ALL_KEY = "all"


def _rows() -> dict:
    got = cache.egnyte_wirings.get(_ALL_KEY)
    if got is not None:
        return got
    from models import EgnyteWiring
    db = SessionLocal()
    try:
        rows = {(r.slot, r.scope_id or ""): r.path for r in db.query(EgnyteWiring).all()}
    except Exception:
        return {}          # never let wiring lookup break a surface; fall back to defaults
    finally:
        db.close()
    cache.egnyte_wirings.set(_ALL_KEY, rows)
    return rows


def raw_value(slot: str, scope_id: str = "") -> str | None:
    """The stored wiring for (slot, scope_id), or None if unset."""
    return _rows().get((slot, (scope_id or "").lower() if scope_id else ""))


def effective(slot: str) -> tuple[str, str]:
    """The slot's default-template value and where it came from:
    ('custom' | 'env' | 'default'). Overrides are per-record and not part of
    this - callers resolving a specific record check raw_value(slot, scope)."""
    spec = _SLOTS_BY_ID.get(slot)
    if spec is None:
        return "", "default"
    stored = raw_value(slot)
    if stored:
        return stored, "custom"
    for var in spec["env"]:
        v = os.getenv(var, "").strip()
        if v:
            return v, "env"
    return spec["default"], "default"


# ── person-folder resolution ─────────────────────────────────────────────────

def _person_context(emp, db) -> dict:
    """Placeholder values for one NexusEmployee row."""
    entity_name = legal_name = ""
    if getattr(emp, "company", ""):
        from models import HrEntity
        ent = db.query(HrEntity).filter(HrEntity.id == emp.company).first()
        entity_name = (ent.name if ent else "") or ""
        legal_name = (ent.legal_name if ent else "") or ""
    person = (getattr(emp, "display_name", "") or "").strip() \
        or f"{(emp.first_name or '').strip()} {(emp.last_name or '').strip()}".strip()
    bucket = "Contractors" if (emp.employment_type or "") == "contractor" else "Employees"
    return {
        "entity": entity_name,
        # The company's folder may carry its legal name: Aarav Construction's
        # is "MCD Service Inc" (12/01/2026 - none of its people ever resolved).
        "legal": legal_name,
        "bucket": bucket,
        "person": person,
        "email": (emp.work_email or "").lower(),
    }


def fill(template: str, ctx: dict) -> str:
    out = template
    for k, v in ctx.items():
        out = out.replace("{%s}" % k, v)
    return out


def _fold(s: str) -> str:
    """Comparison key: lowercase, punctuation dropped, whitespace collapsed -
    so "GGCon Pvt Ltd." (the HR entity name) matches the real Egnyte folder
    "GGCon Pvt. Ltd (India)" instead of failing on a dot."""
    out = "".join(c for c in (s or "").lower() if c not in ".,'’")
    return " ".join(out.split())


_LIST_PREFIX_RE = re.compile(r"^\d+\s*[.\-:)]*\s*")   # "1. ", "01 - ", "2) "


def _fold_loose(s: str) -> str:
    """_fold, plus a leading list-number marker stripped ("1. ", "01 - ",
    "2) ") - so a subfolder named plain "Employment Documents" matches a
    candidate written as "1. Employment Documents" (or a new company's
    folder is numbered when the wired name isn't, or vice versa) without
    every numbering variant needing to be listed by hand."""
    return _LIST_PREFIX_RE.sub("", _fold(s))


def _plural_blind(s: str) -> str:
    """_fold_loose with a plural s dropped from each word: "3. Timesheet &
    Attendance" is "Timesheets & Attendance", "Employee" is "Employees"."""
    return " ".join(w[:-1] if len(w) > 3 and w.endswith("s") else w for w in _fold_loose(s).split())


def _list_children(parent: str) -> list[str] | None:
    from services import egnyte as svc
    try:
        return [f["name"] for f in svc.list_folder(parent or "/")["folders"]]
    except svc.EgnyteError as e:
        # Filing (svc.patient): only "not there" / "no access" is an answer.
        # A busy or broken Egnyte read as "no such folder" lost signed Time
        # Sheets and made a second folder beside the real one (12/01/2026).
        if svc.is_patient() and e.status not in (403, 404):
            raise
        return None


def _best_match(names: list[str], want_name: str, loose: bool = False) -> str | None:
    """The name in `names` that best matches `want_name` - exact folded match
    -> folded prefix -> folded substring, first hit wins. `loose` also strips
    a leading list-number marker from both sides first (see _fold_loose)."""
    keyfn = _fold_loose if loose else _fold
    want = keyfn(want_name)
    for matches in (
        lambda n: keyfn(n) == want,
        lambda n: keyfn(n).startswith(want),
        lambda n: want in keyfn(n),
        lambda n: _plural_blind(n) == _plural_blind(want_name),
    ):
        hit = next((n for n in names if matches(n)), None)
        if hit:
            return hit
    return None


def _match_child(parent: str, want_name: str) -> str | None:
    """The real child folder name of `parent` that best matches `want_name`.
    None if `parent` can't be listed or nothing matches. Shared by _match_path
    (per template segment) and the my-documents subfolder-candidate search."""
    names = _list_children(parent)
    if names is None:
        return None
    return _best_match(names, want_name)


def _entity_parent_template(template: str) -> tuple[str, str]:
    """Split a template at {entity}: (everything before it, everything
    after it - e.g. ("/Shared/#Entities", "Human Resources/{bucket}/{person}
    /Contractor Documents") for the default my-documents template."""
    idx = template.find("{entity}")
    if idx == -1:
        return template, ""
    before = template[:idx].rstrip("/")
    after = template[idx + len("{entity}"):].lstrip("/")
    return before, after


def _match_candidates(names: list[str], want_name: str) -> list[str]:
    """Every name matching `want_name` at the single BEST tier (exact, else
    prefix, else substring) - not just the first hit. A short/generic entity
    name can legitimately be a prefix of several real folders ("Greens
    Global" of both "Greens Global, Inc" and "Greens Global India, LLC");
    returning all of them lets the caller disambiguate by checking which one
    actually contains the person, instead of silently trusting whichever the
    API happened to list first."""
    want = _fold(want_name)
    for matches in (
        lambda n: _fold(n) == want,
        lambda n: _fold(n).startswith(want),
        lambda n: want in _fold(n),
    ):
        hits = [n for n in names if matches(n)]
        if hits:
            return hits
    return []


def _match_path_from(root: str, segs: list[str]) -> str | None:
    """Like _match_path, but starting from an already-resolved `root`
    instead of matching every segment from scratch."""
    cur = root
    for seg in segs:
        hit = _match_child(cur, seg)
        if not hit:
            return None
        cur = f"{cur}/{hit}"
    return cur


def _find_folder(root: str, want_name: str, max_depth: int = 4, max_calls: int = 25) -> str | None:
    """Bounded breadth-first search under `root` for a folder matching
    `want_name` (same exact -> prefix -> substring folded matching as
    everywhere else). Depth and total Egnyte calls are capped so a large or
    oddly-shaped tree can't hang a request. This is the fallback for a
    company whose real folder depth doesn't match the template's assumed
    Human Resources/{bucket} layers - it finds the person wherever they
    actually are under the entity folder, so a brand-new company's own
    filing shape resolves without a template or wiring change."""
    calls = 0
    frontier = [root]
    for _ in range(max_depth):
        next_frontier = []
        for folder in frontier:
            if calls >= max_calls:
                return None
            names = _list_children(folder)
            calls += 1
            if names is None:
                continue
            hit = _best_match(names, want_name)
            if hit:
                return f"{folder.rstrip('/')}/{hit}"
            next_frontier.extend(f"{folder.rstrip('/')}/{n}" for n in names)
        frontier = next_frontier
        if not frontier:
            break
    return None


def _match_path(path: str) -> str | None:
    """Resolve `path` against what actually exists, matching EVERY segment
    (not just the person at the end) - real folder names carry punctuation,
    legal suffixes and per-person suffixes the template can't know
    ("GGCon Pvt. Ltd (India)", "Aarav Mehta - 1982"). None when some segment
    matches nothing (a genuinely missing folder)."""
    from services import egnyte as svc
    segs = [s for s in svc.norm(path).split("/") if s]
    cur = ""
    for seg in segs:
        hit = _match_child(cur, seg)
        if not hit:
            return None
        cur = f"{cur}/{hit}"
    return svc.norm(cur)


# ── folder groups (rule-based cohort wiring) ────────────────────────────────
# RULE_FIELDS is the closed vocabulary a rule may use - the AI parser is told
# exactly these and nothing else, so a prompt can only ever produce conditions
# the matcher below actually understands.
RULE_FIELDS = {
    "entity_country":  "Country of the person's employing legal entity (hr_entities.country): US, IN, ...",
    "company":         "Employing legal entity, by name (hr_entities.name)",
    "department":      "Department name on the person",
    "division":        "Functional division on the person",
    "employment_type": "full_time | part_time | contractor | intern",
    "status":          "onboarding | active | inactive",
    "location":        "Person's location field (substring match)",
    "pay_type":        "hourly (paid on the biweekly cycle - 'biweekly salary') | fixed (monthly salary)",
    "pay_currency":    "USD | INR (payroll currency)",
}


def _rule_context(db) -> dict:
    """Prefetched lookups one rule evaluation sweep needs - entities by id and
    payroll rows by email - so matching 60 people is 2 queries, not 120."""
    from models import HrEntity
    ents = {e.id: e for e in db.query(HrEntity).all()}
    pay = {}
    try:
        from models import PayrollRate
        pay = {(r.employee_email or "").lower(): r for r in db.query(PayrollRate).all()}
    except Exception:
        pass
    return {"entities": ents, "payroll": pay}


def person_matches(emp, rule: list, rctx: dict) -> bool:
    """Does this employee satisfy EVERY condition of `rule`?
    Comparisons are folded (case/punctuation-insensitive); unknown fields fail
    closed so a malformed rule matches nobody rather than everybody."""
    ent = rctx["entities"].get(emp.company or "")
    pay = rctx["payroll"].get((emp.work_email or "").lower())
    for cond in (rule or []):
        field = (cond.get("field") or "").strip()
        want = _fold(str(cond.get("value") or ""))
        if not field or not want:
            return False
        if field == "entity_country":
            got = _fold(getattr(ent, "country", "") or "")
        elif field == "company":
            got = _fold(getattr(ent, "name", "") or "")
        elif field == "department":
            got = _fold(emp.department or "")
        elif field == "division":
            got = _fold(getattr(emp, "division", "") or "")
        elif field == "employment_type":
            got = _fold(emp.employment_type or "")
        elif field == "status":
            got = _fold(emp.status or "active")
        elif field == "location":
            if want not in _fold(emp.location or ""):
                return False
            continue
        elif field == "pay_type":
            got = _fold(getattr(pay, "pay_type", "") or "")
        elif field == "pay_currency":
            got = _fold(getattr(pay, "currency", "") or "")
        else:
            return False
        if got != want:
            return False
    return True


def _groups(db) -> list:
    """Enabled folder groups, newest first (cached alongside the wirings)."""
    got = cache.egnyte_wirings.get("groups")
    if got is not None:
        return got
    from models import EgnyteFolderGroup
    try:
        rows = (db.query(EgnyteFolderGroup)
                .filter(EgnyteFolderGroup.enabled == 1)
                .order_by(EgnyteFolderGroup.created_at.desc()).all())
        rows = [{"id": r.id, "name": r.name, "rule": r.rule or [], "path": r.path} for r in rows]
    except Exception:
        return []
    cache.egnyte_wirings.set("groups", rows)
    return rows


def group_for_person(emp, db) -> dict | None:
    groups = _groups(db)
    if not groups:
        return None
    rctx = _rule_context(db)
    for g in groups:
        if g["rule"] and person_matches(emp, g["rule"], rctx):
            return g
    return None


def people_matching(rule: list, db) -> list:
    """Every current (non-offboarded, mailboxed) employee the rule matches."""
    from models import NexusEmployee
    if not rule:
        return []
    rctx = _rule_context(db)
    rows = (db.query(NexusEmployee)
            .filter(NexusEmployee.status != "offboarded")
            .filter(NexusEmployee.work_email != "").all())
    return [e for e in rows if person_matches(e, rule, rctx)]


def person_label(emp) -> str:
    return (getattr(emp, "display_name", "") or "").strip() \
        or f"{(emp.first_name or '').strip()} {(emp.last_name or '').strip()}".strip()


def resolve_person_folder(slot: str, emp, db) -> dict:
    """Resolve a person-scoped slot for one employee.

    Returns {"folder": str|None, "source": "override"|"template",
             "proposed": str} - folder None means nothing exists in Egnyte yet;
    `proposed` is the filled template for a create-it flow or error message.
    An explicit per-person override is trusted verbatim (the manager pointed at
    a real folder; re-matching it could only un-fix what they fixed).

    My HR - My Documents no longer has its own slot: it shows the SAME folder
    as people.person-folder, grouped by subfolder via
    list_person_document_groups() below (which drops subfolders named in
    people.my-documents-excluded-subfolder-names) - so there is exactly one
    root to resolve and one place a manager points it, and the employee view
    can never drift out of sync with where HR's own Documents panel is
    looking."""
    email = (getattr(emp, "work_email", "") or "").lower()
    override = raw_value(slot, email)
    if override:
        return {"folder": override, "source": "override", "proposed": override}

    template, _src = effective(slot)
    ctx = _person_context(emp, db)

    # Folder group: a rule-matched cohort parent beats the template. The person
    # is a SUBFOLDER of the group's folder (matched by name, same folding as
    # everywhere); my-documents keeps its template tail under that.
    grp = group_for_person(emp, db) if ctx["person"] else None
    if grp:
        tail = fill(template.split("{person}", 1)[1], ctx) if "{person}" in template else ""
        proposed = f"{grp['path'].rstrip('/')}/{ctx['person']}{tail}"
        matched = _match_path(f"{grp['path'].rstrip('/')}/{ctx['person']}")
        if matched:
            return {"folder": matched + tail, "source": "group", "proposed": proposed}
        return {"folder": None, "source": "group", "proposed": proposed}

    filled = fill(template, ctx)
    if "{" in filled or not ctx["person"]:
        # a placeholder had no value (no company set, no name) - unresolvable
        return {"folder": None, "source": "template", "proposed": filled}

    if "{entity}" not in template or not ctx["entity"]:
        # No entity placeholder to disambiguate - resolve the old way.
        matched = _match_path(filled)
        if matched is None and "{bucket}" in template:
            other = "Employees" if ctx["bucket"] == "Contractors" else "Contractors"
            matched = _match_path(fill(template, {**ctx, "bucket": other}))
        if matched is None:
            return {"folder": None, "source": "template", "proposed": filled}
        return {"folder": matched, "source": "template", "proposed": filled}

    # A company name is often a genuine PREFIX of several real folders
    # ("Greens Global" of both "Greens Global, Inc" and "Greens Global
    # India, LLC") - matching the entity name alone and trusting whichever
    # folder the API lists first is exactly the ambiguity that risks
    # showing one entity's documents under another. Instead: find every
    # real folder that matches the entity name at the single best tier,
    # then for EACH one check whether this person actually has a folder
    # inside it (rigid Human Resources/{bucket}/{person} first, then a
    # bounded search at any depth). The first candidate where the person is
    # actually found wins - the person's own folder is the tie-breaker, not
    # folder-listing order.
    entities_root, rest_template = _entity_parent_template(template)
    entity_names = _list_children(entities_root)
    candidates = _match_candidates(entity_names or [], ctx["entity"])
    if ctx.get("legal"):
        candidates += [n for n in _match_candidates(entity_names or [], ctx["legal"]) if n not in candidates]
    for entity_name in candidates:
        entity_root = f"{entities_root.rstrip('/')}/{entity_name}"
        rest_filled = fill(rest_template, ctx)
        if "{" not in rest_filled:
            segs = [s for s in rest_filled.split("/") if s]
            got = _match_path_from(entity_root, segs)
            if got is None and "{bucket}" in rest_template:
                other = "Employees" if ctx["bucket"] == "Contractors" else "Contractors"
                other_segs = [s for s in fill(rest_template, {**ctx, "bucket": other}).split("/") if s]
                got = _match_path_from(entity_root, other_segs)
            if got is None and "{bucket}" in rest_template:
                got = _match_inactive(entity_root, rest_template, ctx)
            if got:
                return {"folder": got, "source": "template", "proposed": filled}
            # Filing never goes looking elsewhere once the company's own HR
            # folder is there: a same-named folder under Applications or
            # Disciplinaries is not the person's file. They get one of their own.
            from services import egnyte as svc
            if svc.is_patient() and segs and _match_path_from(entity_root, segs[:-1]):
                continue
        found = _find_folder(entity_root, ctx["person"])
        if found:
            return {"folder": found, "source": "discovered", "proposed": filled}
    return {"folder": None, "source": "template", "proposed": filled}


# ── My Documents (employee view): whole person folder, minus hidden names ──

def _excluded_subfolder_names() -> list[str]:
    csv, _src = effective("people.my-documents-excluded-subfolder-names")
    return [c.strip() for c in csv.split(",") if c.strip()]


def is_excluded_child(name: str) -> bool:
    """True if `name` matches one of the wired hidden-folder names (Confidential
    etc) - folded and loose-folded, same matching as everywhere else so a
    numbered variant ("2. Confidential") still hides."""
    excluded = _excluded_subfolder_names()
    return any(_fold(name) == _fold(x) or _fold_loose(name) == _fold_loose(x) for x in excluded)


def is_excluded_path(root: str, path: str) -> bool:
    """True if `path` (already confirmed to live under `root`) falls inside an
    excluded subfolder of root - checked by name on the first path segment
    past root, so the download endpoint can block it without re-listing."""
    from services import egnyte as svc
    rel = svc.norm(path)[len(svc.norm(root)):].strip("/")
    first_seg = rel.split("/", 1)[0] if rel else ""
    return bool(first_seg) and is_excluded_child(first_seg)


def list_person_document_groups(root: str) -> dict | None:
    """What an employee should see under My Documents, keeping the SAME
    folder shape as Egnyte itself (Neil/Visesh, Sep 10 - "I want the folder
    also same they are in Egnyte", not one flattened list): the subfolders
    of `root`, in Egnyte's own order, each with its own files, except
    subfolders matching is_excluded_child (Confidential/Internal &
    Confidential etc); plus any files sitting loose directly in `root`.
    Not recursive past that first level - deep enough to mirror the real
    folder tree without an unbounded walk on every My HR page load.
    Returns {"rootFiles": [...], "folders": [{"name", "files": [...]}]},
    or None if `root` can't be listed at all."""
    from services import egnyte as svc
    try:
        listing = svc.list_folder(root)
    except svc.EgnyteError:
        return None

    def _files(entries):
        return [
            {"name": f["name"], "path": f["path"], "size": f.get("size"),
             "lastModified": f.get("last_modified") or f.get("lastModified")}
            for f in entries
        ]

    # The subfolders are listed side by side (each is one Egnyte round trip,
    # ~1-2 s) instead of one after another; Egnyte's order is kept.
    from concurrent.futures import ThreadPoolExecutor
    subs = [sub for sub in listing.get("folders", []) if not is_excluded_child(sub["name"])]

    def _list(sub):
        try:
            return svc.list_folder(f"{root.rstrip('/')}/{sub['name']}")
        except svc.EgnyteError:
            return None

    with ThreadPoolExecutor(max_workers=min(6, max(1, len(subs)))) as pool:
        # Under the caller's context, so svc.watch() sees these calls too.
        listings = list(pool.map(svc.run_in_context(_list), subs))
    folders = [
        {"name": sub["name"], "files": _files(sub_listing.get("files", []))}
        for sub, sub_listing in zip(subs, listings) if sub_listing is not None
    ]
    return {"rootFiles": _files(listing.get("files", [])), "folders": folders}


# ── the person's folder set (Pranshu, 12/09/2026) ───────────────────────────
# A new hire gets <Company>/Human Resources/<Employees or Contractors>/<Name>
# with the six subfolders of people.person-subfolders, made right after the
# hire is saved (folder_after_hire). The company folder is found by name -
# never the first folder that merely starts with it ("Greens Global" is not
# "Greens Global India, LLC") - and the bucket is made when the company has
# none yet. Everything Nexus files lands in one of the six (person_subfolder).

_LEGAL_FORMS = {"inc", "llc", "ltd", "pvt", "private", "limited", "corp", "corporation",
                "co", "company", "lp", "llp", "pllc", "plc"}


def _company_key(name: str) -> str:
    """A company name without its legal form or a note in brackets: "Greens
    Global, Inc" and "GGCon Pvt. Ltd (India)" are "greens global" and "ggcon"."""
    words = _fold(re.sub(r"\(.*?\)", " ", name or "")).split()
    while words and words[-1] in _LEGAL_FORMS:
        words.pop()
    return " ".join(words)


def _exists(path: str) -> bool:
    """Is the folder there? Asked of the folder itself: a 404 is no, any other
    Egnyte trouble is raised (a busy Egnyte is never a missing folder)."""
    from services import egnyte as svc
    try:
        return (svc.list_folder(svc.norm(path), count=1) or {}).get("isFolder", True)
    except svc.EgnyteError as e:
        if e.status != 404:
            raise
        return False


def _company_folder(root: str, ctx: dict) -> str:
    """The ONE folder under `root` that is this person's company: by its name,
    else its legal name - the same name, else the same name without "Inc" /
    "LLC" / "Pvt. Ltd", else the only folder that starts with or holds it.
    Raises ValueError when no folder or several fit: a person's documents are
    never put under a company that only looks like theirs. A busy Egnyte is
    raised as such, so the caller tries again."""
    from services import egnyte as svc
    names = _list_children(root)
    if names is None:                      # the listing failed: busy (raised) or really not there
        if not _exists(root):
            raise ValueError(f"There is no folder {root} in Egnyte.")
        names = []
    wants = [w for w in (ctx.get("entity"), ctx.get("legal")) if w]
    for key in (_fold, _company_key):
        for want in wants:
            hits = [n for n in names if key(n) == key(want)]
            if len(hits) == 1:
                return f"{root.rstrip('/')}/{hits[0]}"
    for want in wants:
        hits = _match_candidates(names, want)
        if len(hits) == 1:
            return f"{root.rstrip('/')}/{hits[0]}"
        if len(hits) > 1:
            raise ValueError(f"More than one company folder in {root} fits {want} ({', '.join(hits)}) - "
                             "pin this person's folder on their card.")
    for want in wants:                     # a listing that missed it is not proof it is gone
        if _exists(f"{root.rstrip('/')}/{want}"):
            return svc.norm(f"{root}/{want}")
    raise ValueError(f"There is no folder for {wants[0] if wants else 'this company'} in {root} yet - "
                     "create the company's folder in Egnyte first.")


def _new_person_parent(template: str, ctx: dict) -> str:
    """Where a new person folder goes: the template's folder above {person}.
    The company is found by _company_folder, every folder below it is
    matched as Egnyte names it, and only the last one (Employees or
    Contractors) is made when the company has none yet - a missing
    Human Resources folder is a ValueError, never invented."""
    from services import egnyte as svc
    if "{entity}" not in template or not ctx["entity"]:
        parent = _match_path(fill(template, ctx).rpartition("/")[0])
        if parent is None:
            raise ValueError(f"The folder {fill(template, ctx).rpartition('/')[0]} does not exist in Egnyte yet.")
        return parent
    root, rest = _entity_parent_template(template)
    cur = _company_folder(fill(root, ctx), ctx)
    segs = [s for s in fill(rest, ctx).split("/") if s][:-1]          # the person's own name is the leaf
    for i, seg in enumerate(segs):
        hit = _match_child(cur, seg)
        if hit:
            cur = f"{cur}/{hit}"
        elif _exists(f"{cur}/{seg}"):
            cur = f"{cur}/{seg}"
        elif i == len(segs) - 1:
            cur = f"{cur}/{seg}"
            svc.create_folder(cur)
        else:
            raise ValueError(f"{cur} has no {seg} folder yet - create it in Egnyte first.")
    return svc.norm(cur)


def _same_person(folder_name: str, person: str) -> bool:
    """The folder is this person's: their name, or their name and a note
    ("Aarav Mehta - 1982") - never a longer name (Amy Bolanos's folder is not
    Amy Bo's)."""
    got, want = _fold(folder_name), _fold(person)
    if not want or not got.startswith(want):
        return False
    rest = got[len(want):].lstrip()
    return not rest or not rest[0].isalpha()


def person_subfolders() -> list[str]:
    raw, _src = effective("people.person-subfolders")
    return [s.strip().strip("/") for s in (raw or "").split(",") if s.strip().strip("/")]


def _add_subfolders(folder: str, fresh: bool) -> None:
    """The six, the ones missing only: "3. Timesheet & Attendance" counts for
    Timesheets & Attendance, so no twin is made beside a real one."""
    from services import egnyte as svc
    have = set() if fresh else {_plural_blind(n) for n in (_list_children(folder) or [])}
    for sub in person_subfolders():
        if _plural_blind(sub) in have:
            continue
        try:
            svc.create_folder(f"{folder}/{sub}")
        except svc.EgnyteError as e:
            # Made later by the first document filed into it (person_subfolder).
            print(f"[egnyte] subfolder {sub} not made in {folder}: {e}")


def person_subfolder(folder: str, name: str) -> str:
    """`folder`'s subfolder called `name`: the one already there whatever its
    number, case or plural s (a numbered one first), else made with the
    standard set's spelling ("Employment Documents" -> "1. Employment
    Documents"). Every filer goes through here, so nothing Nexus files grows
    a seventh folder beside the six."""
    from services import egnyte as svc
    want = _plural_blind(name)
    hits = [n for n in (_list_children(folder) or []) if _plural_blind(n) == want]
    hit = next((n for n in hits if _fold(n) != _fold_loose(n)), hits[0] if hits else "")
    if not hit:
        hit = next((s for s in person_subfolders() if _plural_blind(s) == want), name)
        svc.create_folder(f"{folder.rstrip('/')}/{hit}")
    return svc.norm(f"{folder}/{hit}")


def provision_person_folder(emp, db, subfolders: bool = False, new_hire: bool = False) -> str:
    """The person's Egnyte folder - found, else made with the six subfolders
    under the wired location - and its path.

    A folder HR already keeps gets nothing added by filing (Charmi,
    12/01/2026: signed Time Sheets left an empty "Confidential" beside "6.
    Internal & Confidential"); HR's own Create Folder (`subfolders`) adds the
    missing ones. `new_hire` (the hire, and the filing of their offer and
    packet) takes only a folder that is really theirs - their name, a pinned
    folder or their folder group - never one found elsewhere under the
    company (an Applications folder) or a longer name; else theirs is made.
    Raises ValueError with a human message when there is nowhere to make it."""
    from services import egnyte as svc
    existing = resolve_person_folder("people.person-folder", emp, db)
    folder = existing["folder"]
    ctx = _person_context(emp, db)
    if folder and new_hire and existing["source"] != "override" and (
            existing["source"] == "discovered" or not _same_person(folder.rstrip("/").rsplit("/", 1)[-1], ctx["person"])):
        folder = None
    if folder:
        if subfolders:
            _add_subfolders(folder, fresh=False)
        return folder
    if not ctx["person"]:
        raise ValueError("This person has no name in People, so there is no folder to create.")
    grp = group_for_person(emp, db)
    if grp:
        # The group's path was verified to exist when the group was saved.
        folder = svc.norm(f"{grp['path']}/{ctx['person']}")
    else:
        template, _src = effective("people.person-folder")
        filled = fill(template, ctx)
        if "{" in filled:
            raise ValueError("This person is missing a company or name in People, so there is no wired location to create the folder in.")
        folder = svc.norm(f"{_new_person_parent(template, ctx)}/{filled.rpartition('/')[2]}")
    made = svc.create_folder(folder)
    _add_subfolders(folder, fresh=bool(made.get("created")) if isinstance(made, dict) else False)
    return folder


NEW_HIRE_RETRY_SEC = (60, 300, 900)      # a busy Egnyte is tried again; then HR is told


def _try_new_hire_folder(emp_id: str) -> tuple:
    """One try: (folder, '') made, ('', why) not, ('', '') nothing to do.
    `why` ends in "!" when trying again cannot help (nowhere to make it)."""
    from models import NexusEmployee
    from services import egnyte as svc
    if not svc.configured():
        return "", ""
    db = SessionLocal()
    try:
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == emp_id).first()
        if emp is None:
            return "", ""
        with svc.patient(60):
            folder = provision_person_folder(emp, db, new_hire=True)
            # A rehire's folder waits in #Inactive, or a contractor coming back
            # as an employee in Contractors: it comes back where it belongs.
            try:
                folder = place_person_folder(emp, db) or folder
            except ValueError as e:            # the folder is theirs all the same
                _tell_hr(emp_id, "Egnyte Folder Not Moved",
                         f"Nexus could not move {{name}}'s Egnyte folder: {e} Move it on Egnyte by hand.")
        if emp.work_email:
            import egnyte_docs_cache
            egnyte_docs_cache.forget(emp.work_email.lower())
        return folder, ""
    except ValueError as e:
        return "", f"{e}!"
    except Exception as e:   # noqa: BLE001 - Egnyte busy or down: tried again
        print(f"[egnyte] no folder made for new hire {emp_id}: {type(e).__name__}: {e}")
        return "", "Egnyte did not answer after several tries."
    finally:
        db.close()


def _tell_hr_no_folder(emp_id: str, why: str) -> None:
    """HR hears that the new hire has no folder and files their documents by
    hand (Pranshu, 12/09/2026) - the company's HR contact, else the Super
    Administrators; the bell opens the person's Documents tab."""
    _tell_hr(emp_id, "Egnyte Folder Not Made",
             f"Nexus could not make {{name}}'s Egnyte folder: {why.rstrip('!')} Make it on their Documents "
             "tab (Create Folder, or Choose Existing Folder) and file their hiring documents there by hand.")


def provision_new_hire(emp_id: str, tell_hr: bool = False) -> str:
    """Make a new hire's folder - a thread's whole body, never raises. Egnyte
    trouble is tried again after NEW_HIRE_RETRY_SEC; when it still cannot be
    made (or nowhere is there to make it), `tell_hr` bells HR. A hire by hand
    asks for that: a signed offer's filing makes the folder later and tells
    HR itself (hr_life_events.run_filing)."""
    why = ""
    for wait in (0, *NEW_HIRE_RETRY_SEC):
        time.sleep(wait)
        folder, why = _try_new_hire_folder(emp_id)
        if folder or not why or why.endswith("!"):
            break
    if why and tell_hr:
        _tell_hr_no_folder(emp_id, why)
    return "" if why else folder


# ── where the person's folder sits (Charmi / Neil call, 12/18/2026) ────────
# Employees or Contractors by their employment type, and inside that bucket's
# #Inactive once they have left: "anyone who has left or is no longer with the
# company is now inactive" - "if the offboarding is complete, it needs to move
# into inactive." A folder is moved only from one of these four places to
# another; one HR keeps anywhere else, or a folder group, stays where it is.

INACTIVE = "#Inactive"


def _is_inactive(name: str) -> bool:
    return _fold(name).lstrip("#").strip() == "inactive"


def _inactive_child(parent: str) -> str | None:
    """`parent`'s #Inactive folder as Egnyte names it ("#Inactive", "Inactive")."""
    return next((n for n in (_list_children(parent) or []) if _is_inactive(n)), None)


def _person_seg(rest_template: str) -> int:
    segs = [s for s in rest_template.split("/") if s]
    return next((i for i, s in enumerate(segs) if "{person}" in s), -1)


def _match_inactive(entity_root: str, rest_template: str, ctx: dict) -> str | None:
    """The person's folder inside Employees/#Inactive or Contractors/#Inactive
    (their own bucket first), the template's tail kept."""
    i = _person_seg(rest_template)
    if i < 1:
        return None
    other = "Employees" if ctx["bucket"] == "Contractors" else "Contractors"
    for bucket in (ctx["bucket"], other):
        segs = [s for s in fill(rest_template, {**ctx, "bucket": bucket}).split("/") if s]
        parent = _match_path_from(entity_root, segs[:i])
        inactive = _inactive_child(parent) if parent else None
        if inactive:
            got = _match_path_from(f"{parent}/{inactive}", segs[i:])
            if got:
                return got
    return None


def _same_path(a: str, b: str) -> bool:
    return _fold((a or "").rstrip("/")) == _fold((b or "").rstrip("/"))


def place_person_folder(emp, db) -> str:
    """Move the person's folder to where it belongs now - their bucket, and its
    #Inactive once they are Left - and return the new path ('' = nothing moved).
    A pinned folder's pin follows it. Raises ValueError with a human message
    when it cannot be moved (a folder of that name is already there)."""
    from services import egnyte as svc
    if group_for_person(emp, db):
        return ""                              # a folder group decides where they are
    template, _src = effective("people.person-folder")
    entities_root, rest = _entity_parent_template(template)
    segs = [s for s in rest.split("/") if s]
    i = _person_seg(rest)
    if "{entity}" not in template or i < 1 or i != len(segs) - 1 or "{bucket}" not in segs[i - 1]:
        return ""                              # a layout without <bucket>/<person>: nothing to place
    found = resolve_person_folder("people.person-folder", emp, db)
    folder = found["folder"]
    if not folder:
        return ""                              # none yet - making one is the hire's job
    ctx = _person_context(emp, db)
    company = _company_folder(fill(entities_root, ctx), ctx)
    hr = _match_path_from(company, [fill(s, ctx) for s in segs[:i - 1]])
    if not hr:
        return ""
    places = []                                # (bucket, path) of the four places Nexus manages
    for bucket in ("Employees", "Contractors"):
        name = _match_child(hr, bucket)
        if name:
            places.append((bucket, f"{hr}/{name}"))
            inactive = _inactive_child(f"{hr}/{name}")
            if inactive:
                places.append((bucket, f"{hr}/{name}/{inactive}"))
    parent, _, leaf = svc.norm(folder).rpartition("/")
    if found["source"] != "override" and not _same_person(leaf, ctx["person"]):
        return ""                              # a longer name is someone else's folder - never moved
    if not any(_same_path(parent, p) for _b, p in places):
        return ""                              # HR keeps it somewhere else on purpose
    bucket_dir = next((p for b, p in places if b == ctx["bucket"] and not _is_inactive(p.rsplit("/", 1)[1])), "")
    want = bucket_dir or f"{hr}/{ctx['bucket']}"
    if (emp.status or "") == "offboarded":
        inactive = _inactive_child(want) if bucket_dir else None
        want = f"{want}/{inactive or INACTIVE}"
    if _same_path(parent, want):
        return ""
    dest = svc.norm(f"{want}/{leaf}")
    if _exists(dest):
        raise ValueError(f"{dest} is already there, so {leaf} was left in {parent} - move it by hand.")
    # Contractors or #Inactive the first time - each level made in turn (a made one is left as it is).
    for level in ([want.rsplit("/", 1)[0]] if (emp.status or "") == "offboarded" else []) + [want]:
        svc.create_folder(level)
    svc.move_item(folder, dest)
    email = (emp.work_email or "").lower()
    if found["source"] == "override" and email:
        from models import EgnyteWiring
        row = (db.query(EgnyteWiring)
               .filter(EgnyteWiring.slot == "people.person-folder", EgnyteWiring.scope_id == email).first())
        if row is not None:
            row.path, row.updated_by, row.updated_at = dest, "nexus", now_iso()
            db.commit()
    if email:
        import egnyte_docs_cache
        egnyte_docs_cache.forget(email)
    return dest


def rename_person_folder(emp_id: str, was: str) -> str:
    """A new hire corrected their legal name (12/22/2026): the folder made under
    the old spelling takes the new one, so their papers stay in one place. A
    pinned folder, someone else's, or a new name already taken is left alone.
    Runs in a worker thread. Returns the new path ('' = nothing renamed)."""
    from types import SimpleNamespace
    from models import NexusEmployee
    from services import egnyte as svc
    if not svc.configured():
        return ""
    db = SessionLocal()
    try:
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == emp_id).first()
        if emp is None:
            return ""
        old = SimpleNamespace(**{**{c.name: getattr(emp, c.name) for c in emp.__table__.columns}, "display_name": was})
        found = resolve_person_folder("people.person-folder", old, db)
        parent, _, leaf = svc.norm(found["folder"] or "").rpartition("/")
        if not parent or found["source"] in ("override", "discovered") or _fold(leaf) != _fold(was):
            return ""
        dest = f"{parent}/{_person_context(emp, db)['person']}"
        if _exists(dest):
            return ""
        svc.move_item(f"{parent}/{leaf}", dest)
        return dest
    finally:
        db.close()


def _tell_hr(emp_id: str, title: str, text: str) -> None:
    """A bell to the person's HR (the company's HR contact, else the Super
    Administrators) that opens their Documents tab."""
    from models import NexusEmployee
    db = SessionLocal()
    try:
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == emp_id).first()
        if emp is None:
            return
        import hr_life_events
        import hr_probation
        from routers.hr import _hr_notify
        name = person_label(emp) or "This person"
        for to in hr_probation.hr_recipients(db, emp):
            _hr_notify(db, to, f"{title} - {name}", text.replace("{name}", name), ref_id=emp.id,
                       requested_by="nexus", action=hr_life_events._documents_action(emp))
        db.commit()
    except Exception as e:   # noqa: BLE001 - a thread has nobody to raise to
        print(f"[egnyte] HR not told about {emp_id}: {type(e).__name__}: {e}")
    finally:
        db.close()


def _place_now(emp_id: str) -> None:
    """A thread's whole body, never raises: place the folder, a busy Egnyte
    tried again; HR is told when it still cannot be moved."""
    from models import NexusEmployee
    from services import egnyte as svc
    why = ""
    for wait in (0, *NEW_HIRE_RETRY_SEC):
        time.sleep(wait)
        db = SessionLocal()
        try:
            emp = db.query(NexusEmployee).filter(NexusEmployee.id == emp_id).first()
            if emp is None:
                return
            with svc.patient(60):
                place_person_folder(emp, db)
            return
        except ValueError as e:
            why = str(e)
            break
        except Exception as e:   # noqa: BLE001 - Egnyte busy or down: tried again
            print(f"[egnyte] folder not placed for {emp_id}: {type(e).__name__}: {e}")
            why = "Egnyte did not answer after several tries."
        finally:
            db.close()
    if why:
        _tell_hr(emp_id, "Egnyte Folder Not Moved",
                 f"Nexus could not move {{name}}'s Egnyte folder: {why} Move it on Egnyte by hand.")


def place_folder_later(emp_id: str) -> None:
    """After a change that moves the folder (Left, back from Left, Employee <->
    Contractor) is committed: place it from a thread. Nothing when Egnyte is
    not connected."""
    from services import egnyte as svc
    if not svc.configured():
        return
    import threading
    threading.Thread(target=_place_now, args=(emp_id,), name="place-person-folder", daemon=True).start()


def folder_after_hire(db, emp, tell_hr: bool = False) -> None:
    """Once the hire is saved, make their Egnyte folder from a thread
    (Pranshu, 12/09/2026). Nothing when Egnyte is not connected."""
    from services import egnyte as svc
    if not svc.configured():
        return
    import after_saved
    from models import NexusEmployee
    eid = emp.id
    # Onboarding = this hire is saved (a rehire's row was there before it).
    # Up to ten minutes: a signing request commits after its sealed copies go.
    after_saved.run_when_saved(
        db, lambda s: s.query(NexusEmployee.id).filter(NexusEmployee.id == eid,
                                                       NexusEmployee.status == "onboarding").first() is not None,
        lambda: provision_new_hire(eid, tell_hr=tell_hr), tries=300, label="new hire's Egnyte folder")


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
