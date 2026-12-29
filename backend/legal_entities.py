"""Accounting > Entities (Neil, 11/17/2026) - the rules. Pure functions only.

An entity is an Intacct entity (location) code. Its legal record lives in
`legal_entities` (models.LegalEntity); its figures are read live from the
books; its owners are either a deal's members in Investor Relations (an entity
that IS a deal) or `legal_entity_owners` rows (every other entity) - one home
per entity, never both. The routes (routers/accounting_entities.py) read the
rows and the books and hand them in here.

Structure charts follow the convention tax and legal teams draw them in, by
the entity's TAX classification (what the IRS sees it as):

    corporation  rectangle            (C or S corporation; an S is marked "S")
    partnership  triangle             (multi-member LLC, LP, GP)
    disregarded  rectangle + oval     (single-member LLC)
    trust        octagon
    individual   circle               (a person, an IRA)
    couple       two circles          (a married couple who keep their books together)
    unknown      dashed rectangle     (not set yet)

People are entities too (Neil, 12/17/2026: "Entities in accounting can also
sometimes be people or a husband/wife"). The books carry a family's own
codes - Rajesh & Darshana Kadakia, Neil & Archana Kadakia, Vani Kadakia -
with their homes, their business and payroll and their investments as
locations under them. Such an entity is an `individual` or a `joint`
(married couple) type: it has no formation, registered agent, manager or
dissolution; its `formed_state` is the state the person lives in; its
`signers` are THE PEOPLE (one for an individual, two for a couple), each with
the code of their own entity when they have one; it is owned by nobody (a
person is where ownership ends) and owns what records name it as owner.
Nexus never keeps a Social Security number - the EIN box takes only an EIN
the IRS gave the person (as an employer).

`shape_of` is the ONE place that decides it; the frontend's legend and
diagrams read the shape key, never the type.
"""
from __future__ import annotations

import re
from datetime import date

ENTITY_TYPES = {
    "llc_single": "Single-Member LLC",
    "llc_multi": "Multi-Member LLC",
    "lp": "Limited Partnership",
    "gp": "General Partnership",
    "c_corp": "C Corporation",
    "s_corp": "S Corporation",
    "trust": "Trust",
    "other": "Other",
    "individual": "Individual",
    "joint": "Married Couple",
}
PERSON_TYPES = ("individual", "joint")
# What a person or a couple does not have: the screen hides these and the save refuses them.
COMPANY_ONLY = {"formedOn": "Date Formed", "registeredAgent": "Registered Agent", "agentRenewsOn": "Agent Renews On",
                "foreignStates": "Also Registered In", "management": "Managed By", "managerCode": "Manager",
                "managerName": "Manager", "dba": "Doing Business As", "companyId": "Nexus Company",
                "fiscalYearEnd": "Fiscal Year Ends"}
TAX_CLASSES = {
    "disregarded": "Disregarded Entity",
    "partnership": "Partnership",
    "s_corp": "S Corporation",
    "c_corp": "C Corporation",
    "trust": "Trust",
    "individual": "Individual",
}
_TYPE_TAX = {"llc_single": "disregarded", "llc_multi": "partnership", "lp": "partnership", "gp": "partnership",
             "c_corp": "c_corp", "s_corp": "s_corp", "trust": "trust", "individual": "individual", "joint": "individual"}
STATUSES = {"active": "Active", "inactive": "Inactive", "dissolved": "Dissolved", "sold": "Sold"}
ENDED = ("dissolved", "sold")
MANAGEMENT = {"member": "Member-Managed", "manager": "Manager-Managed", "board": "Board of Directors", "trustee": "Trustee"}
OWNER_KINDS = ("entity", "investor", "person")
# Investor Relations profile types -> chart shape.
_INVESTOR_SHAPE = {"individual": "individual", "ira": "individual", "trust": "trust", "llc": "partnership",
                   "partnership": "partnership", "corporation": "corporation"}

US_STATES = frozenset((
    "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND "
    "OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU"
).split())

_CODE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]{0,39}$")
_LOCATION = re.compile(r"^[^-]+-[^-]+$")
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_MMDD = re.compile(r"^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$")


def valid_code(code: str) -> bool:
    return bool(_CODE.match(code or ""))


def is_historical(code: str) -> bool:
    """An H code (H61001) is a historical one, kept in the books for history:
    never on the Entities list or the chart (Neil, 12/14/2026)."""
    return (code or "")[:1] in ("H", "h")


def is_main_code(code: str) -> bool:
    """A legal entity's code ends in 000 (71000); every other code (71001,
    69002, 15001-1) is a location under one (Neil, 12/14/2026)."""
    return (code or "").endswith("000") and not is_historical(code)


def is_location_code(code: str) -> bool:
    """A dash code: 15001-1 is a location of 15001."""
    return bool(_LOCATION.match(code or ""))


def parent_of_location(code: str) -> str:
    return code.split("-")[0] if is_location_code(code) else ""


def main_of(code: str, parents: dict) -> str:
    """The legal entity a location rolls up to: up the books' parents until a
    code ending in 000, else the dash code's own parent, else ''."""
    seen, at = set(), code
    while at and at not in seen:
        seen.add(at)
        if at != code and is_main_code(at):
            return at
        at = parents.get(at) or parent_of_location(at)
    return ""


def kind_of(code: str, stored: str = "") -> str:
    """'historical', 'entity' or 'location'. An H code is always historical;
    otherwise what the record says, else the code: ending in 000 = entity."""
    if is_historical(code):
        return "historical"
    if stored in ("entity", "location"):
        return stored
    return "entity" if is_main_code(code) else "location"


def is_person(entity_type: str) -> bool:
    """An individual or a married couple - not a company."""
    return (entity_type or "") in PERSON_TYPES


# The words only a company's name carries, and what a person's looks like without them -
# frontend/src/components/accounting/entities/entityWords.js `lookLikePerson`, word for word.
_COMPANY_WORDS = re.compile(
    r"\b(llc|l\.?l\.?c|inc|incorporated|corp|corporation|co|company|lp|l\.?p|llp|gp|ltd|limited|pvt|private|plc|trust|fund|"
    r"partners|partnership|holdings|group|capital|investments?|inv\d*|properties|services?|management|consulting|real estate|"
    r"bank|md|dds|pc|pa|associates|foundation|ventures|enterprises?|global)\b", re.I)
_COUPLE = re.compile(r"[A-Z][a-z'-]+\s*(?:&|and)\s*[A-Z][a-z'-]+\s+[A-Z][A-Za-z'-]+(?:\s+[A-Z][A-Za-z'-]+)?")
_NAME_WORD = re.compile(r"[A-Z][a-z'-]+|[A-Z]\.")


def look_like_person(name: str) -> str:
    """'joint', 'individual' or '' - what a name in the books reads as. The Entities
    screen only OFFERS it; an AI assistant is kept away from it (nexus_mcp_accounting)."""
    n = re.sub(r"\.\s*$", "", str(name or "")).strip()
    if not n or re.search(r"[\d(),/]", n) or _COMPANY_WORDS.search(n):
        return ""
    if _COUPLE.fullmatch(n):
        return "joint"
    words = n.split()
    return "individual" if 2 <= len(words) <= 4 and all(_NAME_WORD.fullmatch(w) for w in words) else ""


def people_count_ok(entity_type: str, n: int) -> bool:
    """One person for an individual, at most two for a couple."""
    return n <= (1 if entity_type == "individual" else 2 if entity_type == "joint" else 20)


def tax_class_of(entity_type: str, tax_class: str = "") -> str:
    """The tax classification: typed, else the one the type has by default
    ('' when neither says)."""
    if tax_class in TAX_CLASSES:
        return tax_class
    return _TYPE_TAX.get(entity_type or "", "")


def shape_of(entity_type: str, tax_class: str = "") -> str:
    if entity_type == "joint":
        return "couple"
    t = tax_class_of(entity_type, tax_class)
    if t == "individual":
        return "individual"
    if t in ("c_corp", "s_corp"):
        return "corporation"
    if t in ("partnership", "disregarded", "trust"):
        return t
    return "unknown"


def investor_shape(investor_type: str) -> str:
    return _INVESTOR_SHAPE.get((investor_type or "").lower(), "individual")


def type_line(entity_type: str, tax_class: str = "") -> str:
    """'Multi-Member LLC, taxed as a partnership' - the words the page shows."""
    t = ENTITY_TYPES.get(entity_type or "", "")
    if is_person(entity_type):
        return t
    tc = tax_class_of(entity_type, tax_class)
    if not tc:
        return t
    if not t:
        return f"Taxed as {_TAX_PHRASE[tc]}"
    if entity_type in ("c_corp", "s_corp", "trust") and tc == _TYPE_TAX[entity_type]:
        return t
    return f"{t}, " + ("disregarded for tax" if tc == "disregarded" else f"taxed as {_TAX_PHRASE[tc]}")


_TAX_PHRASE = {"individual": "an individual", "disregarded": "a disregarded entity", "partnership": "a partnership", "s_corp": "an S corporation",
               "c_corp": "a C corporation", "trust": "a trust"}


# ── EIN ──────────────────────────────────────────────────────────────────────
def ein_digits(raw: str) -> str:
    return re.sub(r"\D", "", raw or "")


def valid_ein(raw: str) -> bool:
    d = ein_digits(raw)
    return len(d) == 9 and d != "000000000"


def format_ein(raw: str) -> str:
    d = ein_digits(raw)
    return f"{d[:2]}-{d[2:]}" if len(d) == 9 else ""


def mask_ein(last4: str) -> str:
    return f"XX-XXX{last4}" if last4 else ""


# ── Checks on what is typed ──────────────────────────────────────────────────
def clean_day(v: str, field: str) -> str:
    v = (v or "").strip()
    if not v:
        return ""
    if not _DAY.match(v):
        raise ValueError(f"{field} must be a date (YYYY-MM-DD).")
    try:
        date.fromisoformat(v)
    except ValueError:
        raise ValueError(f"{field} is not a real date.")
    return v


def clean_mmdd(v: str) -> str:
    v = (v or "").strip()
    if not v:
        return ""
    if not _MMDD.match(v):
        raise ValueError("Fiscal Year End must be a month and day (MM-DD).")
    return v


def clean_state(v: str, field: str = "State") -> str:
    v = (v or "").strip().upper()
    if not v:
        return ""
    if v not in US_STATES and v not in ("IN", "GB", "MX"):
        raise ValueError(f"{field} must be a two-letter state code.")
    return v


def clean_pct(v) -> float | None:
    if v is None or v == "":
        return None
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise ValueError("A percentage must be a number.")
    if not (0 < x <= 100):
        raise ValueError("A percentage must be more than 0 and no more than 100.")
    return round(x, 4)


def total_pct(pcts) -> float:
    return round(sum(float(p) for p in pcts if p is not None), 4)


# ── Ownership walks ─────────────────────────────────────────────────────────
def look_through(target: str, owners_of: dict, limit: int = 12) -> list:
    """Who ultimately owns `target`, and how much, through every chain.

    owners_of: {node_id: [(owner_id, pct or None), ...]}. An owner with no
    owners of its own (or none recorded) is an ultimate owner. Percentages
    multiply down a chain and add up across chains; a link with no percentage
    makes that chain's share unknown, never a guess. A loop (A owns B owns A)
    stops where it repeats.

    -> [{id, pct, via, partlyUnknown}]: `via` = the entities between the owner
    and the target, top down; `pct` None when no chain's share is known.
    Biggest first, unknowns last."""
    found: dict = {}

    def record(node, share, via):
        row = found.setdefault(node, {"pct": 0.0, "known": False, "unknown": False, "via": via})
        if share is None:
            row["unknown"] = True
        else:
            row["pct"] += share
            row["known"] = True
        if len(via) < len(row["via"]):
            row["via"] = via

    def walk(node, share, path, seen):
        live = [(o, p) for o, p in owners_of.get(node) or [] if o not in seen]
        if node != target and (not live or len(path) >= limit):
            record(node, share, list(reversed(path[:-1])))
            return
        for owner, pct in live:
            nxt = None if share is None or pct is None else share * float(pct) / 100.0
            walk(owner, nxt, path + [owner], seen | {owner})

    walk(target, 100.0, [], {target})
    out = [{"id": n, "pct": round(r["pct"], 4) if r["known"] else None, "via": r["via"],
            "partlyUnknown": r["known"] and r["unknown"]} for n, r in found.items()]
    out.sort(key=lambda r: (r["pct"] is None, -(r["pct"] or 0), r["id"]))
    return out


def owns_cycle(owned: str, owner: str, owners_of: dict) -> bool:
    """Would recording `owner` as an owner of `owned` close a loop? True when
    `owned` already sits above `owner` in the chain (or they are the same)."""
    if owned == owner:
        return True
    stack, seen = [owner], set()
    while stack:
        n = stack.pop()
        if n == owned:
            return True
        if n in seen:
            continue
        seen.add(n)
        stack.extend(o for o, _ in owners_of.get(n) or [])
    return False


def guess_type(name: str, members: int = 0) -> str:
    """A starting point for Fill From, from the name: never saved by itself."""
    low = (name or "").lower()
    if re.search(r"\btrust\b", low):
        return "trust"
    if re.search(r"\b(inc|corp|corporation|pvt|ltd)\b", low):
        return "c_corp"
    if re.search(r"\b(l\.?p\.?|lp)\b", low) and "llc" not in low:
        return "lp"
    if "llc" in low:
        return "llc_multi" if members > 1 else "llc_single" if members == 1 else ""
    return ""


def clean_name(name: str) -> str:
    """The books spell names 'Greens Austin, LLC.' - the trailing dot goes."""
    return re.sub(r"\.\s*$", "", " ".join(str(name or "").split()))
