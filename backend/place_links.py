"""One Place: which place is this? (Neil, 12/05/2026, integration pass round 1,
plan https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz.)

Before this, every module worked out for itself which property a Cubby
facility, a work site or a deal was - by spelling, again on every use.
Production showed where that ends: Fairfield matched no property (they are
named Fairfield (East) and (West)) and Valley Center matched two that share a
parcel number, the winner decided by load order.

Now a PROPERTY CARRIES ITS CONNECTIONS, each picked from the module that owns
the other end, and every reader asks this module - never its own match:

    company          payload `companyId`        property_links.property_company
    ledger entity    payload `entityCode`       entity_code() here
    books location   payload `ledgerLocation`   ledger_location() / location_fits() here
    Cubby facility   payload `cubbyFacilityId`  facility_for_property() / property_for_facility()
    work sites       payload `workSiteIds`      site_ids() / property_for_site()
    investor deal    ir_funds.property_asset_id (Investor Relations keeps it)   deals_for()
    Google listing,
    ads campaigns    Marketing's own site mapping, reached through the facility  marketing_site()

The owning system stays the source: Cubby for the facility, Intacct for the
entity. Nothing here copies a figure.

Rules:
  * One facility is ONE property, one work site is ONE property, one books
    location is ONE property (Neil, 12/17/2026: "Yes" - two places on one
    location would each read the other's figures). A parcel
    group carries the rest: a parcel with nothing of its own reads its lead
    property's facility and entity.
  * NOTHING CONNECTS BY ITSELF. The old match (the ticket rules' override map,
    the site model, the exact name) is kept in `matched_property` for two
    jobs only: it still answers for a facility nobody has confirmed yet, so
    this release changes no ticket, unit list or map on the day it ships; and
    it is what the confirm screen offers. `facility_fits` / `site_fits` /
    `deal_fits` are the suggestions - plain rules, no AI - and a person
    confirms each one (routers/place_connections.py).
  * A connection is written ONLY through Asset Management's per-row save
    (routers/property_assets._apply_changes), which calls `check_row` under
    its lock - never a second write path.
  * A private property stays private: the mapping is a fact about the place
    and is kept whoever asks, but every screen filters what it SHOWS
    (property_links.viewable), and a refusal never names a property the
    saver could not open.
"""
import math
import re

import models
import property_links

FACILITY_KEY = "cubbyFacilityId"
SITES_KEY = "workSiteIds"
ENTITY_KEY = "entityCode"
# The Intacct location under that entity that books this one place (a store, a parcel) -
# Neil, 12/16/2026: "each place's Intacct sub-location ... confirmed by a person".
LOCATION_KEY = "ledgerLocation"
SITES_CAP = 12
# A work site this close to a property's map point is at it.
NEAR_M = 250

# Words every Greens place shares - matching one says nothing.
_STOP = {"greens", "green", "storage", "self", "the", "of", "and", "at", "a", "an", "parcel", "property",
         "llc", "inc", "lp", "site", "facility", "lot", "office", "yard", "shop", "main", "new"}
_STREET = {"rd", "road", "st", "street", "ave", "avenue", "blvd", "boulevard", "dr", "drive", "ln", "lane",
           "way", "pkwy", "parkway", "hwy", "highway", "suite", "ste", "unit", "ct", "court", "pl", "place",
           "north", "south", "east", "west", "n", "s", "e", "w", "ca", "tx", "usa", "us"}


def norm(s) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(s or "").lower()).strip()


def digits(s) -> str:
    return re.sub(r"\D", "", str(s or ""))


def _words(s) -> list:
    return [w for w in norm(s).split() if w]


def place_words(name) -> list:
    """The words that tell one place from another: "Greens Storage Valley
    Center" -> ["valley", "center"]."""
    return [w for w in _words(name) if w not in _STOP]


# ── The properties ────────────────────────────────────────────────────────────

def live_properties(db) -> list:
    """Real-estate properties (not deleted, not vehicles / equipment), in a
    fixed order. Private ones are included: see the module docstring."""
    rows = [p for p in db.query(models.PropertyAsset).all()
            if not (p.payload or {}).get("deleted") and property_links.asset_kind(p) == "property"]
    return sorted(rows, key=lambda p: p.id)


def lead_id(prop) -> str:
    return (prop.parent_id or "").strip() if prop is not None else ""


def _chain(db, prop, by_id=None) -> list:
    """The property, then its lead property."""
    if prop is None:
        return []
    out = [prop]
    pid = lead_id(prop)
    if pid:
        parent = by_id.get(pid) if by_id is not None else db.get(models.PropertyAsset, pid)
        if parent is not None:
            out.append(parent)
    return out


def confirmed_facility(prop) -> str:
    """The Cubby facility a person connected to THIS row ('' = none)."""
    return str(((prop.payload or {}) if prop is not None else {}).get(FACILITY_KEY) or "").strip()


def site_ids(prop) -> list:
    """The work sites a person connected to THIS row."""
    raw = ((prop.payload or {}) if prop is not None else {}).get(SITES_KEY)
    if not isinstance(raw, list):
        return []
    return list(dict.fromkeys(str(x).strip() for x in raw if str(x or "").strip()))


# ── Ledger entity ─────────────────────────────────────────────────────────────

def entity_code(db, prop, by_id=None) -> str:
    """The property's Intacct entity: its own, else its lead property's."""
    for p in _chain(db, prop, by_id):
        code = str((p.payload or {}).get(ENTITY_KEY) or "").strip()
        if code:
            return code
    return ""


def properties_for_entity(db, code: str, props=None) -> list:
    """Every live property whose books are this entity (parcels through
    their lead included)."""
    code = (code or "").strip()
    if not code:
        return []
    props = live_properties(db) if props is None else props
    by_id = {p.id: p for p in props}
    return [p for p in props if entity_code(db, p, by_id) == code]


def own_entity(prop) -> str:
    """The entity a person linked THIS row to ('' = none - a parcel then
    reads its lead's through entity_code)."""
    return str(((prop.payload or {}) if prop is not None else {}).get(ENTITY_KEY) or "").strip()


def ledger_location(prop) -> str:
    """The Intacct location a person confirmed books this row ('' = none)."""
    return str(((prop.payload or {}) if prop is not None else {}).get(LOCATION_KEY) or "").strip()


_DIRS = {"n", "s", "e", "w", "north", "south", "east", "west", "ne", "nw", "se", "sw"}


def _street_key(text: str) -> str:
    """'8023 West Parmer Lane' and '8023 W Parmer Lane, Austin' -> '8023 parmer':
    the house number and the first word of the street name."""
    words = re.findall(r"[a-z0-9]+", (text or "").lower())
    if len(words) < 2 or not words[0].isdigit():
        return ""
    name = next((w for w in words[1:] if not w.isdigit() and w not in _DIRS), "")
    return f"{words[0]} {name}" if name else ""


def _parcel_key(text: str) -> str:
    """A parcel number with its punctuation dropped: '187-170-64-00' -> '187170640',
    'R606430' -> 'r606430'. Trailing zero groups are kept off so '918-200-027'
    and '918200027-1' meet on their shared front. '' when too short to mean
    anything (fewer than six characters)."""
    t = re.sub(r"^\s*apn\s*#?\s*", "", (text or "").strip().lower())
    k = re.sub(r"[^a-z0-9]", "", t)
    return k if len(k) >= 6 else ""


def _parcel_meets(a: str, b: str) -> bool:
    if not a or not b:
        return False
    if a == b:
        return True
    short, long_ = sorted((a, b), key=len)
    # One carries a county's check digit or trailing zeros the other leaves off.
    return len(short) >= 8 and long_.startswith(short) and len(long_) - len(short) <= 3


def location_fits(prop, locations: list, taken=()) -> str:
    """The ONE books location (code) that names this place, by rules - its
    parcel number, else its street number and street name; '' when none or
    more than one fits. `locations` are [{code, name}] under the place's
    entity; a group location ('(G) ...') and one in `taken` are never offered.
    A suggestion only: a person confirms it (Entities > Match Books Locations)."""
    pl = (prop.payload or {}) if prop is not None else {}
    parcels = [k for k in (_parcel_key(pl.get("apn") or ""), _parcel_key(pl.get("taxId") or "")) if k]
    street = _street_key(pl.get("address") or "")
    pool = [x for x in locations or [] if x.get("code") and x["code"] not in taken
            and not str(x.get("name") or "").lstrip().startswith("(")]
    hits = [x["code"] for x in pool if any(_parcel_meets(k, _parcel_key(_parcel_part(x.get("name") or ""))) for k in parcels)]
    if not hits and street:
        hits = [x["code"] for x in pool if _street_key(x.get("name") or "") == street]
    hits = list(dict.fromkeys(hits))
    return hits[0] if len(hits) == 1 else ""


def _parcel_part(name: str) -> str:
    """The parcel number in a location's name: the whole name ('R606430',
    '187-100-36-00', 'APN 918-200-027') or its last part ('El Cajon Valley,
    377-261-15-00')."""
    last = (name or "").split(",")[-1].strip()
    return last if re.search(r"\d{3}", last) and not re.search(r"[a-z]{3,}\s", last.lower()) else name


# ── Cubby facility ────────────────────────────────────────────────────────────

def facility_owner(db, facility_id: str, props=None):
    """The property a person connected this facility to, or None."""
    fid = (facility_id or "").strip()
    if not fid:
        return None
    props = live_properties(db) if props is None else props
    return next((p for p in props if confirmed_facility(p) == fid), None)


def _site_models() -> list:
    """Every site model (ticket_property_link owns the reader and its guard)."""
    import ticket_property_link
    return ticket_property_link._site_models()


def _override_map(db) -> dict:
    """Cubby facility id -> property id, from the ticket rules (the setting
    that had no screen). Read as part of the old match only."""
    import ticket_property_link
    return ticket_property_link.get_rules(db)["facilityPropertyMap"]


def match_model(model: dict, props: list):
    """SiteModelSection.jsx matchSiteModel, in reverse: the property a site
    model is about (id, then APN, then exact normalized name)."""
    by_id = next((p for p in props if p.id == model.get("id")), None)
    if by_id is not None:
        return by_id
    apn = digits(model.get("apn"))
    if apn:
        hit = next((p for p in props if digits((p.payload or {}).get("apn")) == apn), None)
        if hit is not None:
            return hit
    name = norm(model.get("name"))
    if name:
        return next((p for p in props if norm(property_links.display_name(p)) == name), None)
    return None


def _facility_names(fac) -> set:
    return {norm(fac.name), norm((fac.data or {}).get("internalName"))} - {""}


def matched_property(db, facility_id: str, props=None, overrides=None, site_models=None):
    """(property, how) the OLD match gives an unconfirmed facility: the
    override map, then the site model, then the exact name. A property that
    already carries a confirmed facility is never the match for another one.
    how: 'override' | 'model' | 'name' | ''."""
    fid = (facility_id or "").strip()
    if not fid:
        return None, ""
    props = live_properties(db) if props is None else props
    free = [p for p in props if not confirmed_facility(p)]
    overrides = _override_map(db) if overrides is None else overrides
    override = overrides.get(fid)
    if override:
        return next((p for p in free if p.id == override), None), "override"
    for m in (_site_models() if site_models is None else site_models):
        if (m.get("cubbyFacilityId") or "") == fid:
            hit = match_model(m, free)
            if hit is not None:
                return hit, "model"
    fac = db.get(models.CubbyFacility, fid)
    if fac is not None:
        names = _facility_names(fac)
        hit = next((p for p in free if norm(property_links.display_name(p)) in names), None)
        if hit is not None:
            return hit, "name"
    return None, ""


def property_for_facility(db, facility_id: str):
    """THE answer to "which property is this Cubby facility": the one a
    person connected, else (until someone confirms it) the old match."""
    fid = (facility_id or "").strip()
    if not fid:
        return None
    props = live_properties(db)
    return facility_owner(db, fid, props) or matched_property(db, fid, props)[0]


def facility_for_property(db, prop) -> str:
    """The Cubby facility a property (or its lead property) is, or ''."""
    if prop is None:
        return ""
    chain = _chain(db, prop)
    for p in chain:
        fid = confirmed_facility(p)
        if fid:
            return fid
    # Nobody confirmed one for this place yet: the old match, never handing
    # out a facility that someone connected elsewhere.
    props = live_properties(db)
    taken = {confirmed_facility(p) for p in props} - {""}
    overrides = _override_map(db)
    site_models = _site_models()
    facilities = db.query(models.CubbyFacility).all()
    free = [p for p in props if not confirmed_facility(p)]
    for p in chain:
        for fid, pid in overrides.items():
            if pid == p.id and fid not in taken:
                return fid
        for m in site_models:
            fid = m.get("cubbyFacilityId") or ""
            if fid and fid not in overrides and fid not in taken:
                hit = match_model(m, free)
                if hit is not None and hit.id == p.id:
                    return fid
        name = norm(property_links.display_name(p))
        for f in facilities:
            if (f.facility_id not in overrides and f.facility_id not in taken
                    and name and name in _facility_names(f)):
                return f.facility_id
    return ""


def facility_source(db, prop) -> str:
    """'confirmed' when a person connected the facility this property reads,
    'matched' when it is still the old match, '' when it has none."""
    if any(confirmed_facility(p) for p in _chain(db, prop)):
        return "confirmed"
    return "matched" if facility_for_property(db, prop) else ""


def marketing_site(db, prop) -> str:
    """The name Marketing files this place's listings, campaigns and budget
    under (google_ads.site_name of its facility), or ''."""
    fid = facility_for_property(db, prop)
    fac = db.get(models.CubbyFacility, fid) if fid else None
    if fac is None:
        return ""
    import google_ads
    return google_ads.site_name(fac.name or "")


# ── Work sites ────────────────────────────────────────────────────────────────

def property_for_site(db, site_id: str, props=None):
    """The property a work site is at, or None. Only ever a confirmed one."""
    sid = (site_id or "").strip()
    if not sid:
        return None
    props = live_properties(db) if props is None else props
    return next((p for p in props if sid in site_ids(p)), None)


def sites_for_property(db, prop, by_id=None) -> list:
    """The work sites at a property; a lead property also answers for its
    parcels' sites, a parcel only for its own."""
    if prop is None:
        return []
    out = list(site_ids(prop))
    if not lead_id(prop):
        kids = ([p for p in by_id.values() if lead_id(p) == prop.id] if by_id is not None
                else db.query(models.PropertyAsset).filter(models.PropertyAsset.parent_id == prop.id).all())
        for k in sorted(kids, key=lambda p: p.id):
            if not (k.payload or {}).get("deleted"):
                out += [s for s in site_ids(k) if s not in out]
    return out


# ── Investor deals ────────────────────────────────────────────────────────────

def deals_for(db, prop) -> list:
    """The investor deals on this property (Investor Relations keeps the
    link on the deal - ir_funds.property_asset_id)."""
    if prop is None:
        return []
    return (db.query(models.IrFund).filter(models.IrFund.property_asset_id == prop.id)
            .order_by(models.IrFund.name).all())


# ── Leases ────────────────────────────────────────────────────────────────────

def property_for_lease(db, lease, props=None):
    """(property, how) for a lease: the property picked on it ('confirmed'),
    else - until someone picks one - the ONE lead property that keeps the
    lease's ledger entity ('entity'). Two places on one set of books is not
    an answer."""
    if lease is None:
        return None, ""
    props = live_properties(db) if props is None else props
    pid = str(getattr(lease, "property_asset_id", "") or "").strip()
    if pid:
        hit = next((p for p in props if p.id == pid), None)
        return (hit, "confirmed") if hit is not None else (None, "")
    leads = [p for p in properties_for_entity(db, getattr(lease, "entity_code", "") or "", props) if not lead_id(p)]
    return (leads[0], "entity") if len(leads) == 1 else (None, "")


# ── A lease's place (Neil, 12/15/2026: "we shouldn't have to re-enter all
# property details") ──────────────────────────────────────────────────────────
# A lease tied to a property types ONE thing, the space inside it. What the
# rent roll calls the lease, and its region, are written from the property on
# every save, so one building reads one way on every lease. The browser shows
# the same words before the save (components/accounting/LeaseProperty.jsx
# leaseLabel / countyText / spaceIn) and both run backend/lease_place_cases.json
# - change the rule, add the case, change both.

_ADDRESS_KEYS = ("address", "city", "state", "zip", "county")
# "Ste 201A", "Unit B-4", "#12": the word, then a short code - one with a
# digit in it, or a letter or two ("Ste A"). "Steel Way" and "space for an RV" are not one.
_SPACE = re.compile(r"(?:\b(ste|suite|unit|bldg|building|space)\b\s*\.?|(#))\s*((?=[a-z-]*\d)[a-z0-9][a-z0-9-]*|[a-z]{1,2}\b)", re.I)
_SPACE_WORD = {"ste": "Ste", "suite": "Ste", "unit": "Unit", "bldg": "Bldg", "building": "Bldg", "space": "Space"}
# The ends of a street name - they tell no street from another.
_STREET_END = {"rd", "road", "dr", "drive", "ave", "avenue", "st", "street", "pkwy", "parkway", "way", "ln", "lane",
               "blvd", "boulevard", "pl", "place", "circle", "cir", "loop", "ct", "court", "hwy", "highway"}


def address_parts(prop, lead=None) -> dict:
    """A property's street, city, state, zip and county as Asset Management
    keeps them. A parcel with no street of its own reads its lead's - the
    street, city, state and zip from the one row, never a street from one and
    a city from the other. A parcel that names no county is in its lead's."""
    pl = prop.payload or {}
    up = (lead.payload or {}) if lead is not None else {}
    src = pl if str(pl.get("address") or "").strip() or lead is None else up
    out = {k: str(src.get(k) or "").strip() for k in _ADDRESS_KEYS}
    out["county"] = out["county"] or str(up.get("county") or "").strip()
    return out


def lease_label(name: str, parts: dict, space: str = "") -> str:
    """What the list calls a lease at a property: the street, the space, the
    city - the property's name when Asset Management has no street for it."""
    # The street alone: an address typed whole in Asset Management ("7601 South
    # Cicero Avenue, Chicago, Illinois") gives its first part, the city its own box.
    street = str((parts or {}).get("address") or "").split(",")[0].strip()
    where = street or str(name or "").strip()
    bits = [where, str(space or "").strip(), str((parts or {}).get("city") or "").strip() if street else ""]
    return ", ".join(b for b in bits if b)


def lease_region(parts: dict) -> str:
    """The county, said one way: "Orange" and "Orange County" are "Orange
    County"; one that already says county ("County of San Diego") stays."""
    county = str((parts or {}).get("county") or "").strip()
    return county if not county or re.search(r"\bcounty\b", county, re.I) else f"{county} County"


def space_in(text) -> str:
    """The suite or unit inside a label typed before ("910 SECR - Ste 201A,
    San Clemente" -> "Ste 201A") - offered to a person, never applied alone."""
    m = _SPACE.search(str(text or ""))
    if not m:
        return ""
    tail = m.group(3).upper()
    return f"#{tail}" if m.group(2) else f"{_SPACE_WORD[m.group(1).lower()]} {tail}"


def _lease_street(line) -> tuple:
    """(street number, the street's words in order) of what leads a line."""
    words = _words(str(line or "").split(",")[0])
    m = re.match(r"\d+", words[0]) if words else None
    return (m.group(0), words[1:]) if m else ("", [])


def lease_fits(typed, props) -> list:
    """The properties a lease typed by hand could be at: [(property, why)].
    Rules, no AI, and only ever a suggestion: the typed line must lead with a
    street number the property's OWN address carries (a range like 7561-7563
    counts both ends); a word of the street, or the street's initials ("910
    SECR" for 910 S El Camino Real), makes it the same street address, and a
    number alone is said as only that. Any same-street answer drops the
    number-only ones. A parcel is its own answer when it has its own street
    (29277 Valley Center Road is not its lead's 28407 Lizard Rocks Road); a
    parcel with none reads its lead's, so the lead answers for both."""
    number, rest = _lease_street(typed)
    if not number:
        return []
    typed_words = set(_words(typed)[1:])
    by_id = {p.id: p for p in props}
    strong, weak = [], []
    for p in props:
        pl = p.payload or {}
        line = str(pl.get("address") or "").strip() or str(pl.get("addressRaw") or "").strip()
        if not line and lead_id(p) in by_id:
            continue                         # no street of its own: its lead is the answer
        p_number, street = _lease_street(line)
        if not p_number:
            continue
        if number != p_number and number not in re.findall(r"\d{3,6}", line.split(",")[0]):
            continue
        core = [w for w in street if w not in _STREET_END and len(w) > 2 and not w.isdigit()]
        initials = "".join(w[0] for w in street)
        first = rest[0] if rest else ""
        same_street = any(w in typed_words for w in core) or (len(first) >= 3 and len(initials) >= 3 and initials.startswith(first))
        (strong if same_street else weak).append((p, "same street address" if same_street else "same street number"))
    return strong or weak


# ── Suggestions (rules, no AI - a person confirms each one) ───────────────────

def _collapse(hits: list, by_id: dict) -> list:
    """[(property, why)] with one row per property, and a parcel group read
    as its lead: several parcels of one place are one answer."""
    out, seen = [], set()
    for p, why in hits:
        lead = by_id.get(lead_id(p)) if lead_id(p) else None
        target = lead if lead is not None else p
        if target.id in seen:
            continue
        seen.add(target.id)
        out.append((target, why))
    return out


def facility_fits(db, fac, props, site_models=None, overrides=None) -> list:
    """The properties a facility could be, best first: [(property, why)].
    Every strict match (not only the first one the old match would take), then
    properties whose name holds the facility's own words or that sit in its
    town. Properties that already carry a facility are left out."""
    by_id = {p.id: p for p in props}
    free = [p for p in props if not any(confirmed_facility(x) for x in _chain(db, p, by_id))]
    hits = []
    overrides = _override_map(db) if overrides is None else overrides
    pid = overrides.get(fac.facility_id)
    if pid and pid in {p.id for p in free}:
        hits.append((by_id[pid], "set for it in the ticket rules"))
    for m in (_site_models() if site_models is None else site_models):
        if (m.get("cubbyFacilityId") or "") != fac.facility_id:
            continue
        apn, name = digits(m.get("apn")), norm(m.get("name"))
        for p in free:
            if p.id == m.get("id"):
                hits.append((p, "its site model"))
            elif apn and digits((p.payload or {}).get("apn")) == apn:
                hits.append((p, "same parcel number as its site model"))
            elif name and norm(property_links.display_name(p)) == name:
                hits.append((p, "same name as its site model"))
    names = _facility_names(fac)
    for p in free:
        if norm(property_links.display_name(p)) in names:
            hits.append((p, "same name"))
    words = place_words(fac.name) or place_words((fac.data or {}).get("internalName"))
    if words:
        phrase = " ".join(words)
        for p in free:
            mine = _words(property_links.display_name(p))
            if all(w in mine for w in words):
                hits.append((p, f'"{phrase.title()}" is in its name'))
            elif norm((p.payload or {}).get("city")) == phrase:
                hits.append((p, f"it is in {phrase.title()}"))
    return _collapse(hits, by_id)


def _meters(lat1, lng1, lat2, lng2) -> float:
    r = 6371000.0
    a1, a2 = math.radians(lat1), math.radians(lat2)
    d1, d2 = a2 - a1, math.radians(lng2 - lng1)
    h = math.sin(d1 / 2) ** 2 + math.cos(a1) * math.cos(a2) * math.sin(d2 / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(h)))


def _point(lat, lng):
    try:
        a, b = float(lat), float(lng)
    except (TypeError, ValueError):
        return None
    return (a, b) if (a or b) and abs(a) <= 90 and abs(b) <= 180 else None


def _street(address) -> tuple:
    """(street number, the street's own words) of an address line."""
    words = _words(str(address or "").split(",")[0])
    number = next((w for w in words if w.isdigit() and len(w) >= 2), "")
    return number, {w for w in words if not w.isdigit() and w not in _STREET and len(w) >= 3}


def site_fits(db, site, props) -> list:
    """The properties a work site could be at: [(property, why)] - its map
    point within NEAR_M of the property's, the same street address, or the
    site's own words in the property's name."""
    by_id = {p.id: p for p in props}
    hits = []
    here = _point(site.latitude, site.longitude)
    number, street = _street(site.address)
    words = place_words(site.name)
    for p in props:
        pl = p.payload or {}
        geo = pl.get("geo") if isinstance(pl.get("geo"), dict) else {}
        there = _point(geo.get("lat"), geo.get("lng"))
        if here and there and _meters(*here, *there) <= max(NEAR_M, int(site.radius_m or 0)):
            hits.append((p, "its map point is at this property"))
            continue
        p_number, p_street = _street(pl.get("addressRaw") or pl.get("address"))
        if number and number == p_number and street & p_street:
            hits.append((p, "same street address"))
            continue
        mine = _words(property_links.display_name(p))
        if words and all(w in mine for w in words):
            hits.append((p, f'"{" ".join(words).title()}" is in its name'))
    return _collapse(hits, by_id)


def deal_fits(db, fund, props) -> list:
    """The properties a deal could be about: [(property, why)] - the same
    ledger entity, or the property name typed on the deal."""
    by_id = {p.id: p for p in props}
    hits = []
    code = (fund.intacct_entity or "").strip()
    typed = norm(fund.property_name)
    for p in props:
        if code and str((p.payload or {}).get(ENTITY_KEY) or "").strip() == code:
            hits.append((p, "same ledger entity"))
        elif typed and norm(property_links.display_name(p)) == typed:
            hits.append((p, "the property name typed on the deal"))
    return _collapse(hits, by_id)


# ── The row save's check (routers/property_assets._apply_changes) ─────────────

class Batch:
    """Who holds which facility and work site, as one batch of row saves goes
    through: read once (under the row save's lock) and kept in step with each
    row the batch takes, so two rows of one batch can hand a connection over
    and never both keep it. Sessions do not autoflush - a query would not see
    the batch's own earlier rows."""

    def __init__(self, db, user):
        self.db, self.user = db, user
        self._facility = None    # facility id -> property id
        self._site = None        # work site id -> property id
        self._location = None    # books location code -> property id
        self.dropped = []        # connections a restore came back without: {id, message}
        self._names = {}

    def _load(self) -> None:
        if self._facility is not None:
            return
        self._facility, self._site, self._location = {}, {}, {}
        for p in live_properties(self.db):
            self._names[p.id] = p
            fid = confirmed_facility(p)
            if fid:
                self._facility.setdefault(fid, p.id)
            loc = ledger_location(p)
            if loc:
                self._location.setdefault(loc, p.id)
            for sid in site_ids(p):
                self._site.setdefault(sid, p.id)

    def facility_holder(self, fid: str) -> str:
        self._load()
        return self._facility.get(fid, "")

    def site_holder(self, sid: str) -> str:
        self._load()
        return self._site.get(sid, "")

    def location_holder(self, loc: str) -> str:
        self._load()
        return self._location.get(loc, "")

    def took(self, pid: str, fid: str, sites: list, loc: str = "") -> None:
        """Row `pid` was accepted carrying this facility, these sites and
        this books location."""
        self._load()
        for k in [k for k, v in self._facility.items() if v == pid]:
            del self._facility[k]
        for k in [k for k, v in self._site.items() if v == pid]:
            del self._site[k]
        for k in [k for k, v in self._location.items() if v == pid]:
            del self._location[k]
        if fid:
            self._facility[fid] = pid
        for sid in sites:
            self._site[sid] = pid
        if loc:
            self._location[loc] = pid

    def name(self, pid: str) -> str:
        """The holder's name for a refusal - never a property the saver
        could not open."""
        p = self._names.get(pid) or self.db.get(models.PropertyAsset, pid)
        if p is None or not property_links.viewable(p, self.user):
            return "another property"
        return property_links.display_name(p) or "another property"


def _payload_kind(payload: dict) -> str:
    """property_links.asset_kind for a payload on its way in."""
    if payload.get("kind"):
        return str(payload["kind"])
    a = str(payload.get("assetType") or "").lower()
    return "vehicle" if "vehicle" in a else "equipment" if "equipment" in a else "property"


def check_row(db, batch: "Batch", pid: str, existing, payload: dict):
    """None when the row's connections may be saved as they stand, else the
    refusal (status, message) - per row, like the company and Egnyte checks.

    A row saved WITHOUT a key keeps what it has (a tab that never read the
    field cannot erase it - nothing is deleted by code); an unchanged value is
    never re-checked. A changed one must name a real facility / work site that
    no other property holds."""
    had = (existing.payload or {}) if existing is not None else {}
    # A books location is one under the entity it was confirmed for: a row
    # moved to another entity with its old location sent back unchanged
    # drops it (the 12/17/2026 review - "In the books as 66001-2" on a 67000
    # property, and 66001-2 never offered to 66000's places again).
    new_ent = str(payload.get(ENTITY_KEY) or "").strip() if ENTITY_KEY in payload else ""
    had_loc = str(had.get(LOCATION_KEY) or "").strip()
    if (new_ent and had_loc and existing is not None and new_ent != entity_code(db, existing)
            and str(payload.get(LOCATION_KEY) or "").strip() == had_loc):
        payload[LOCATION_KEY] = ""
    had_fid = str(had.get(FACILITY_KEY) or "").strip()
    had_sites = site_ids(existing) if existing is not None else []
    new_loc = str(payload.get(LOCATION_KEY) or "").strip() if LOCATION_KEY in payload else had_loc

    if FACILITY_KEY not in payload:
        if had_fid:
            payload[FACILITY_KEY] = had_fid
        new_fid = had_fid
    else:
        raw = payload.get(FACILITY_KEY)
        if raw is not None and not isinstance(raw, str):
            return 400, "The Cubby facility must be picked from the list."
        new_fid = (raw or "").strip()
        payload[FACILITY_KEY] = new_fid

    if SITES_KEY not in payload:
        if had_sites:
            payload[SITES_KEY] = had_sites
        new_sites = had_sites
    else:
        raw = payload.get(SITES_KEY)
        if raw is None:
            raw = []
        if not isinstance(raw, list) or any(not isinstance(x, str) for x in raw):
            return 400, "Work sites must be picked from the list."
        new_sites = list(dict.fromkeys(x.strip() for x in raw if x.strip()))
        payload[SITES_KEY] = new_sites

    # Back from the Trash (it held nothing there): a connection another
    # property took meanwhile stays with that property, and the restore says so.
    if had.get("deleted") and not payload.get("deleted"):
        taken = []
        holder = batch.facility_holder(new_fid) if new_fid and new_fid == had_fid else ""
        if holder and holder != pid:
            fac = db.get(models.CubbyFacility, new_fid)
            taken.append(f"{(fac.name if fac is not None else '') or 'its Cubby facility'} ({batch.name(holder)})")
            payload[FACILITY_KEY] = new_fid = ""
        lost = {}
        for sid in new_sites:
            holder = batch.site_holder(sid) if sid in had_sites else ""
            if holder and holder != pid:
                lost[sid] = holder
        for sid, holder in lost.items():
            site = db.get(models.HrWorkSite, sid)
            taken.append(f"{(site.name if site is not None else '') or 'a work site'} ({batch.name(holder)})")
        if lost:
            payload[SITES_KEY] = new_sites = [s for s in new_sites if s not in lost]
        holder = batch.location_holder(new_loc) if new_loc and new_loc == had_loc else ""
        if holder and holder != pid:
            taken.append(f"books location {new_loc} ({batch.name(holder)})")
            payload[LOCATION_KEY] = new_loc = ""
        if taken:
            batch.dropped.append({"id": pid, "message": "Restored without what another property holds now: "
                                                        + ", ".join(taken) + "."})

    changed_fid = new_fid != had_fid
    added = [s for s in new_sites if s not in had_sites]
    if (changed_fid and new_fid) or added:
        if _payload_kind(payload) != "property":
            return 400, "Only a property connects to a Cubby facility or a work site."
    if changed_fid and new_fid:
        fac = db.get(models.CubbyFacility, new_fid)
        if fac is None:
            return 400, "That facility is not in Cubby - pick one from the list."
        holder = batch.facility_holder(new_fid)
        if holder and holder != pid:
            return 409, (f"{fac.name or 'That facility'} is already connected to {batch.name(holder)} - "
                         "disconnect it there first.")
    if added:
        if len(new_sites) > SITES_CAP:
            return 400, f"A property can hold at most {SITES_CAP} work sites."
        for sid in added:
            site = db.get(models.HrWorkSite, sid)
            if site is None:
                return 400, "That work site is not in the Location Library - pick one from the list."
            holder = batch.site_holder(sid)
            if holder and holder != pid:
                return 409, (f"{site.name or 'That work site'} is already connected to {batch.name(holder)} - "
                             "disconnect it there first.")
    # One books location is one property (Neil, 12/17/2026). Only a location
    # that changed is asked about, like a facility.
    if new_loc and new_loc != had_loc:
        holder = batch.location_holder(new_loc)
        if holder and holder != pid:
            return 409, (f"Books location {new_loc} is already confirmed for {batch.name(holder)} - "
                         "take it off there first.")
    # A row in the Trash holds nothing: its facility, sites and books location
    # are free to connect elsewhere (the row keeps the keys, so a restore brings
    # back those nobody took).
    gone = bool(payload.get("deleted"))
    batch.took(pid, "" if gone else new_fid, [] if gone else new_sites, "" if gone else new_loc)
    return None
