"""Asset Management on the Nexus MCP server: properties, vehicles and heavy
equipment, READ ONLY (docs/Nexus-MCP.md).

The doors are Asset Management's own, asked at every call: the module's grant
(`routers.property_assets.require_asset_read`) and `_visible_ids`, the rule
GET /property-assets/workspace applies - a private asset is officers' alone
and scope rows narrow the rest. An asset the caller may not see is not there.
The Trash is not read.

Never from here, on purpose: a dollar figure (price, value, loan, tax, cost,
rent), a file, photo or map link or a storage path (a row only says it has a
file), a policy, account, meter, registration or title number, a code of any
kind, a contact's phone or email (a vendor's NAME is fine), the ledger entity,
a tenant, Operations' counts. Every field handed over is on an ALLOW list
below: a new field on a record stays out until it is added here.
"""
from __future__ import annotations

import re
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

import models

NO_ASSETS = "Your Nexus access does not include Asset Management"
NOT_FOUND = "Property not found"          # the same words whether it exists or not
HERE = ZoneInfo("America/Los_Angeles")    # the company's clock
PAGE_MAX, TEXT_MAX, DAYS_MAX = 50, 600, 365

# The asset's own fields (frontend/src/asset/lib/propertyFields.js, vehicleFields.js).
ASSET_KEYS = ("siteName", "parcelRole", "country", "apn", "yearBuilt", "constructionType", "stories", "nrsf", "gsf",
              "acreage", "acreageUnit", "zoning", "floodZone", "sprinklered", "placedInService", "coDate",
              "unitsClimate", "unitsNonClimate", "unitsRV", "unitsTotal", "unitsResidential", "unitsCommercial",
              "unitsMailbox", "unitsOther", "insCarrier", "insExpiration", "taxDue", "make", "model", "trim", "color",
              "vin", "plate", "odometer", "regExpiration", "equipType", "serialNumber", "hours", "notes")
# The free-text spec sheet (`snapshot`), by label - the descriptive ones only.
SNAP_LABELS = {"current use", "proposed use", "legal description", "dimensions", "topography", "street frontage",
               "easements / encroachments", "flood zone", "soils / geotech notes", "jurisdiction", "general plan",
               "zoning", "overlays / specific plan", "height / far limits", "setbacks", "parking required",
               "existing structures", "known issues / violations"}
# Each collection's fields (frontend/src/asset/lib/recordTypes.jsx, timelineFields.js).
FIELDS = {
    "maintenance": ("date", "system", "description", "vendor", "status", "nextDue", "notes"),
    "documents": ("category", "title", "dateOf", "version", "notes"),
    "warranties": ("kind", "scope", "party", "startDate", "expiration", "termMonths", "coverage", "notes"),
    "inspections": ("type", "frequency", "ahjRequired", "vendor", "lastCompleted", "nextDue", "notes"),
    "utilities": ("service", "provider", "serviceAddress", "notes"),
    "ahj": ("authority", "jurisdiction", "renewalDate", "notes"),
    "vendors": ("category", "company", "contractStart", "contractEnd", "coiExpiration", "notes"),
    "vservice": ("date", "type", "mileage", "vendor", "nextDue", "nextMileage", "notes"),
    "odometer": ("date", "mileage", "notes"),
    "vdocs": ("category", "title", "dateOf", "notes"),
    "timeline": ("phase", "permit", "agency", "whenRequired", "submittals", "reviewTime", "status", "statusDate", "notes"),
}
ON_ASSET = ("permits", "timeline")        # rows kept on the asset itself, not in property_records
COLLECTIONS = [*FIELDS][:-1] + list(ON_ASSET)
OF_KIND = {"property": ("maintenance", "documents", "warranties", "inspections", "utilities", "ahj", "vendors", *ON_ASSET)}
FLEET = ("vservice", "odometer", "vdocs")
SORT = {"maintenance": ("date", True), "vservice": ("date", True), "odometer": ("date", True), "vdocs": ("dateOf", True),
        "warranties": ("expiration", False), "inspections": ("nextDue", False)}   # (field, newest first)
# A record's dates: collection -> (date field, what it is, the fields that name the row) - criticalItems.js.
RECORD_DATES = {
    "warranties": (("expiration", "Warranty expiration", ("scope", "party", "kind")),),
    "inspections": (("nextDue", "Inspection due", ("type",)),),
    "vendors": (("contractEnd", "Contract end", ("company", "category")),
                ("coiExpiration", "Vendor insurance certificate expiration", ("company", "category"))),
    "ahj": (("renewalDate", "Permit renewal due", ("authority", "jurisdiction")),),
    "maintenance": (("nextDue", "Maintenance follow-up due", ("system", "description")),),
}
DATED = (*RECORD_DATES, "vservice")       # the service log feeds Next Service Due
# A permit row has no fixed fields: its columns are whatever people named them.
_PERMIT_OK = re.compile(r"(?i)permit|approval|type|jurisdiction|agency|status|ball in|expir|date|issued|submitted|approved|note|comment|descr|scope")
_PERMIT_NO = re.compile(r"(?i)fee|cost|price|amount|paid|deposit|bond|valu|\$|account|code|phone|email|contact|url|link|portal|\bfiles?\b|attach")
_P_TYPE = re.compile(r"(?i)^(permit\s*/\s*approval(\s*type)?|permit type|type)$")
_P_NUM = re.compile(r"(?i)^permit\s*(no|number|#)\.?$")
_P_STATUS = re.compile(r"(?i)^(permit\s*)?status$")
_P_EXP = re.compile(r"(?i)expir")
_P_DONE = re.compile(r"(?i)clos|final|expir|void|withdr|cancel|revok|supersed|^n/?a$|not\s*req|complete")
# People type anything into a note: what must never leave is taken out of the words too.
_SCRUB = ((re.compile(r"(?i)\b(?:https?://|www\.)\S+|\bdata:\S+"), "(link left out)"),
          (re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+"), "(email left out)"),
          (re.compile(r"\$\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:k|m|mm|million)\b)?", re.I), "(amount left out)"),
          (re.compile(r"\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b"), "(phone left out)"))

_RO = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}
_REF = {"type": "string", "minLength": 1, "maxLength": 120,
        "description": "The asset's id, or its name (part of the name is enough when only one fits)."}
_LIMIT = {"type": "integer", "minimum": 1, "maximum": PAGE_MAX, "description": f"How many rows, {PAGE_MAX} at most."}
_OFFSET = {"type": "integer", "minimum": 0, "maximum": 100000, "description": "Rows to skip (the next_offset of the last answer)."}
_LEFT_OUT = "Dollar figures, files and links, account and policy numbers, codes and contact details are read in Asset Management in Nexus."


def _tool(name: str, title: str, description: str, props: dict, required: tuple = ()) -> dict:
    return {"name": name, "title": title, "description": description, "annotations": dict(_RO),
            "inputSchema": {"type": "object", "additionalProperties": False, "required": list(required), "properties": props}}


READ_TOOLS = [
    _tool("find_properties", "Find Properties",
          "The properties, vehicles and heavy equipment the caller may see in Asset Management: name, kind, type, stage, "
          "address, company and asset manager. Narrow by words in any order (name, street, city, state, county, asset "
          "manager), kind, state or stage. Never a dollar figure.",
          {"query": {"type": "string", "minLength": 0, "maxLength": 200, "description": "Words to look for, in any order."},
           "kind": {"type": "string", "minLength": 1, "maxLength": 20, "enum": ["property", "vehicle", "equipment"]},
           "state": {"type": "string", "minLength": 0, "maxLength": 40, "description": "A state, as \"CA\" or \"California\"."},
           "stage": {"type": "string", "minLength": 0, "maxLength": 60,
                     "description": "A stage, like \"Stabilized\" or \"Construction\" (a vehicle's is its status, like \"In Service\")."},
           "limit": {**_LIMIT, "description": f"How many rows, {PAGE_MAX} at most (default 10)."}, "offset": _OFFSET}),
    _tool("get_property", "Get Property",
          "One asset from Asset Management, by id or by name: its address, type, stage, company, asset manager and the "
          "descriptive facts on its record (size, units, year built, zoning, a vehicle's make, plate and VIN), how many "
          "rows each of its record collections holds, and the Cubby facility and work sites it is connected to. A name "
          "that fits more than one is refused with the list. Never a dollar figure, a file, a code or an account number.",
          {"property": _REF}, ("property",)),
    _tool("property_records", "Property Records",
          "One record collection of one asset: its rows with their dates, names, statuses and notes. Collections: "
          "maintenance, documents, warranties, inspections, utilities, ahj (authorities), vendors, permits and timeline "
          "for a property; vservice (service log), odometer and vdocs (documents) for a vehicle or equipment. Never a "
          "cost, a file, an account number or a contact's phone or email. Maintenance done through a ticket is read "
          "with search_tickets.",
          {"property": _REF, "collection": {"type": "string", "minLength": 1, "maxLength": 20, "enum": COLLECTIONS},
           "limit": {**_LIMIT, "description": f"How many rows, {PAGE_MAX} at most (default 20)."}, "offset": _OFFSET},
          ("property", "collection")),
    _tool("property_dates", "Property Dates",
          "The dates coming up or already past across the assets the caller may see, or for one asset: insurance and "
          "registration expirations, property tax due dates, permit expirations, warranties, inspections, vendor "
          "contracts and insurance certificates, permit renewals, maintenance follow-ups and next service. Everything "
          f"past due plus what falls within `days` days (60 unless given, {DAYS_MAX} at most), soonest first.",
          {"property": {**_REF, "minLength": 0, "description": _REF["description"] + " Leave out for every asset."},
           "days": {"type": "integer", "minimum": 1, "maximum": DAYS_MAX},
           "limit": {**_LIMIT, "description": f"How many rows, {PAGE_MAX} at most (default {PAGE_MAX})."}, "offset": _OFFSET}),
]
READS = {t["name"] for t in READ_TOOLS}


# ── the doors ────────────────────────────────────────────────────────────────
def _door(user: dict, db: Session):
    """Asset Management's own grant check; returns its router."""
    from routers import property_assets as PA
    try:
        PA.require_asset_read(user=dict(user), db=db)
    except HTTPException:
        raise HTTPException(403, NO_ASSETS)
    return PA


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the Asset Management ones this person must not be shown."""
    mine = {n for n in names if n in READS}
    if not mine:
        return set()
    try:
        _door(user, db)
        return set()
    except HTTPException:
        return mine


def _seen(user: dict, db: Session) -> dict:
    """{id: asset} this person may see: the workspace's own rule, less the Trash."""
    ids = _door(user, db)._visible_ids(db, dict(user))
    return {p.id: p for p in db.query(models.PropertyAsset).all()
            if p.id in ids and not (p.payload or {}).get("deleted")}


# ── reading a row ────────────────────────────────────────────────────────────
def _day(v):
    """A stored date either way it is kept (MM/DD/YYYY or YYYY-MM-DD); None for
    no date and for one that cannot be right (criticalItems.js parseStoredDate)."""
    s = str(v or "").strip()
    m = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])", s)
    us = None if m else re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", s)
    if not m and not us:
        return None
    y, mo, d = (int(m[1]), int(m[2]), int(m[3])) if m else (int(us[3]), int(us[1]), int(us[2]))
    try:
        return date(y, mo, d) if 1900 <= y <= 2100 else None
    except ValueError:
        return None


# An identifier that can read like a phone number (an APN typed 921-300-0125): never taken for one.
_IDS = {"apn", "serialNumber", "vin", "plate"}


def _clean(v, cap: int = TEXT_MAX, ident: bool = False):
    """A value fit to hand over: a number as it is, a date (or a list of them)
    as YYYY-MM-DD, words scrubbed and cut. None for anything else."""
    if isinstance(v, bool) or not isinstance(v, (str, int, float)):
        return None
    if not isinstance(v, str):
        return v
    text = v.strip()
    days = [_day(x) for x in text.split(",")] if text else []
    if days and all(days):
        return ", ".join(d.isoformat() for d in days)
    for pattern, word in (_SCRUB[:-1] if ident else _SCRUB):
        text = pattern.sub(word, text)
    return (text if len(text) <= cap else text[:cap] + " ... (cut)") or None


def _pick(row: dict, keys) -> dict:
    out = {k: _clean(row.get(k), ident=k in _IDS) for k in keys}
    return {k: v for k, v in out.items() if v is not None}


def _snap(pl: dict) -> dict:
    """The spec sheet as {label, lower-cased, brackets dropped: (label, value)} (assetMetrics.js snapMap)."""
    out = {}
    for group in pl.get("snapshot") or []:
        for f in (group.get("fields") if isinstance(group, dict) else None) or []:
            if isinstance(f, dict):
                label = str(f.get("label") or "")
                out[re.sub(r"\s+", " ", re.sub(r"\([^)]*\)", "", label.lower())).strip()] = (label.strip(), f.get("value"))
    return out


def _state(text: str) -> str:
    """"CA" and "California" are one state."""
    from hr_life_events import US_STATES
    raw = (text or "").strip()
    return raw.upper() if raw.upper() in US_STATES else next((c for c, n in US_STATES.items() if n.lower() == raw.lower()), raw)


def _lead(p, seen: dict):
    return seen.get((p.parent_id or str((p.payload or {}).get("parentId") or "")).strip())


def _row(p, seen: dict, companies: dict) -> dict:
    import place_links
    import property_links as L
    pl = p.payload or {}
    lead = _lead(p, seen)
    at = place_links.address_parts(p, lead)        # a parcel with no street of its own reads its lead's
    zipped = re.search(r",\s*([A-Za-z]{2})\s+\d{5}", at["address"])
    row = {"id": p.id, "name": _clean(L.display_name(p), 200) or p.id, "kind": L.asset_kind(p),
           "type": _clean(pl.get("assetType") or p.asset_type, 80), "stage": _clean(pl.get("devStage"), 80),
           "address": _clean(at["address"], 200), "city": _clean(at["city"], 80),
           "state": _clean(_state(at["state"] or (zipped[1] if zipped else "")), 40),
           "zip": _clean(at["zip"], 20), "county": _clean(at["county"], 80),
           "company": _clean(companies.get(str(pl.get("companyId") or "").strip()), 120),
           "assetManager": _clean(p.manager or pl.get("manager"), 120),
           "parcelOf": _clean(L.display_name(lead), 200) if lead is not None and lead.id != p.id else None}
    return {k: v for k, v in row.items() if v is not None}


def _companies(db: Session) -> dict:
    return dict(db.query(models.HrEntity.id, models.HrEntity.name).all())      # ONE read for every row


def _page(rows: list, args: dict, default: int) -> tuple:
    limit, offset = min(int(args.get("limit") or default), PAGE_MAX), int(args.get("offset") or 0)
    return rows[offset:offset + limit], (offset + limit if offset + limit < len(rows) else None)


def _one(seen: dict, ref):
    """The asset by id, else by name - never a guess between two."""
    import property_links as L
    ref = str(ref or "").strip()
    if ref in seen:
        return seen[ref]
    words = ref.casefold().split()
    named = {p.id: L.display_name(p) for p in seen.values()}
    hits = [p for p in seen.values() if named[p.id].casefold() == ref.casefold()] or [
        p for p in seen.values() if words and all(
            w in f"{named[p.id]} {(p.payload or {}).get('siteName') or ''}".casefold() for w in words)]
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise HTTPException(404, NOT_FOUND)
    listed = sorted(f"{_clean(named[p.id], 120)} (id {p.id})" for p in hits)
    raise HTTPException(409, "More than one asset matches that name. Ask which one, then use its id: "
                        + "; ".join(listed[:20]) + (f"; and {len(listed) - 20} more" if len(listed) > 20 else ""))


# ── the tools ────────────────────────────────────────────────────────────────
def find_properties(args: dict, user: dict, db: Session) -> dict:
    from hr_life_events import US_STATES
    seen = _seen(user, db)
    companies = _companies(db)
    words = str(args.get("query") or "").casefold().split()
    kind, state = args.get("kind"), _state(args.get("state") or "").casefold()
    stage = (args.get("stage") or "").strip().casefold()
    rows = []
    for p in seen.values():
        r = _row(p, seen, companies)
        if (kind and r["kind"] != kind) or (state and str(r.get("state") or "").casefold() != state):
            continue
        if stage and not str(r.get("stage") or "").casefold().startswith(stage):
            continue
        hay = " ".join(str(x) for x in (*[v for k, v in r.items() if k != "id"], (p.payload or {}).get("siteName") or "",
                                        US_STATES.get(r.get("state") or "", ""))).casefold()
        if all(w in hay for w in words):
            rows.append(r)
    rows.sort(key=lambda r: (r["name"].casefold(), r["id"]))
    page, more = _page(rows, args, 10)
    return {"total": len(rows), "assets": page, "next_offset": more}


def get_property(args: dict, user: dict, db: Session) -> dict:
    import place_links
    import property_links as L
    seen = _seen(user, db)
    p = _one(seen, args.get("property"))
    pl = p.payload or {}
    R = models.PropertyRecord
    held = dict(db.query(R.collection, func.count(R.id)).filter(R.property_id == p.id).group_by(R.collection).all())
    for key in ON_ASSET:
        held[key] = len([r for r in pl.get(key) or [] if isinstance(r, dict)])
    mine = OF_KIND.get(L.asset_kind(p), FLEET)
    out = {**_row(p, seen, _companies(db)), "facts": _pick(pl, ASSET_KEYS),
           "about": {label: v for key, (label, raw) in _snap(pl).items()
                     if key in SNAP_LABELS and (v := _clean(raw, 300)) is not None},
           "records": {c: int(held.get(c) or 0) for c in COLLECTIONS if c in mine or held.get(c)},
           "photos": len([x for x in (pl.get("images") if isinstance(pl.get("images"), list) else [pl.get("image")]) if x])}
    if pl.get("private"):
        out["private"] = True
    parcels = sorted(L.display_name(c) for c in seen.values() if c.id != p.id and _lead(c, seen) is p)
    if parcels:
        out["parcels"] = [_clean(n, 200) for n in parcels]
    linked = {}
    fid, sites = place_links.confirmed_facility(p), place_links.site_ids(p)     # what a person connected on THIS row
    if fid:
        fac = db.get(models.CubbyFacility, fid)
        linked["cubbyFacility"] = _clean((fac.name if fac is not None else "") or "Connected", 120)
    if sites:
        S = models.HrWorkSite
        linked["workSites"] = sorted(_clean(n, 120) for (n,) in db.query(S.name).filter(S.id.in_(sites)).all() if n)
    out["connectedTo"] = linked
    out["note"] = _LEFT_OUT
    return out


def _permit(row: dict) -> dict:
    out = {str(k)[:60]: _clean(v) for k, v in row.items() if _PERMIT_OK.search(str(k)) and not _PERMIT_NO.search(str(k))}
    return {k: v for k, v in out.items() if v is not None}


def property_records(args: dict, user: dict, db: Session) -> dict:
    import property_links as L
    seen = _seen(user, db)
    p = _one(seen, args.get("property"))
    coll = args.get("collection")
    if coll in ON_ASSET:
        raw = [r for r in (p.payload or {}).get(coll) or [] if isinstance(r, dict)]
        rows = [_permit(r) if coll == "permits" else _pick(r, FIELDS[coll]) for r in raw]
    else:
        R = models.PropertyRecord
        raw = [r.payload or {} for r in db.query(R).filter(R.property_id == p.id, R.collection == coll).all()]
        rows = [{**_pick(r, FIELDS[coll]), **({"files": 1} if r.get("docFile") else {})} for r in raw]
        field, newest = SORT.get(coll, (FIELDS[coll][0], False))
        rows.sort(key=lambda r: str(r.get(field) or ("" if newest else "~")).casefold(), reverse=newest)
    page, more = _page(rows, args, 20)
    return {"asset": _clean(L.display_name(p), 200) or p.id, "assetId": p.id, "collection": coll, "total": len(rows),
            "rows": page, "next_offset": more, "note": _LEFT_OUT}


def _pv(row: dict, pattern) -> str:
    """The first value of a permit row whose column name fits (criticalItems.js permitValue)."""
    return next((str(v or "").strip() for k, v in row.items() if pattern.search(str(k))), "")


def _miles(v) -> float:
    try:
        return max(float(re.sub(r"[^0-9.]", "", str(v or "")) or 0), 0.0)
    except ValueError:
        return 0.0


def _next_service(own, rows: list, vehicle: bool):
    """(day, service type) of the next service, or None - the date half of
    lib/nextService.js: the newest service that names a next target (a date,
    or for a vehicle an odometer) outranks older ones and the asset's own
    field `own`, and a service logged on or after the due day finished it."""
    log = sorted(((d, _miles(r.get("mileage")), r) for r in rows if (d := _day(r.get("date")))),
                 key=lambda x: (x[0], x[1]), reverse=True)
    due, what, later = None, "", log
    for i, (_, at, r) in enumerate(log):
        if _day(r.get("nextDue")) or (vehicle and _miles(r.get("nextMileage")) > at):
            due, what, later = _day(r.get("nextDue")), str(r.get("type") or ""), log[:i]
            break
    else:
        due = _day(own)
    return (due, what) if due and not any(d >= due for d, _, _ in later) else None


def property_dates(args: dict, user: dict, db: Session) -> dict:
    """The Dates tab's own choice of dates - frontend/src/asset/lib/criticalItems.js
    collectCriticalDates (read by lib/datesModel.js). Loan Maturity is in it
    as a DATE only (Neil, 12/26/2026) - never the loan's amount, rate or lender.
    What is coming up leads, soonest first; what already lapsed follows, the
    most recent first, so a warranty that ran out years ago never hides next
    week's inspection."""
    import property_links as L
    seen = _seen(user, db)
    only = _one(seen, args.get("property")) if str(args.get("property") or "").strip() else None
    pool = {only.id: only} if only is not None else seen
    today = datetime.now(HERE).date()
    until = today + timedelta(days=int(args.get("days") or 60))
    R = models.PropertyRecord
    q = db.query(R).filter(R.collection.in_(DATED))                # ONE read for every asset
    recs = [r for r in (q.filter(R.property_id == only.id) if only is not None else q).all() if r.property_id in pool]
    items = []

    def push(p, coll: str, what: str, raw, name=""):
        d = raw if isinstance(raw, date) else _day(raw)
        if d is not None and d <= until:
            items.append({"asset": _clean(L.display_name(p), 200) or p.id, "assetId": p.id, "collection": coll, "what": what,
                          "name": _clean(str(name or ""), 200) or "", "date": d.isoformat(), "days": (d - today).days})

    service: dict = {}
    for r in recs:
        if r.collection == "vservice":
            service.setdefault(r.property_id, []).append(r.payload or {})
    for p in pool.values():
        pl, kind = p.payload or {}, L.asset_kind(p)
        snap = {k: v for k, (_, v) in _snap(pl).items()}
        push(p, "asset", "Insurance policy expiration", pl.get("insExpiration") or snap.get("policy expiration"))
        if kind == "property":
            for one in str(pl.get("taxDue") or snap.get("due dates") or "").split(","):
                push(p, "asset", "Property tax due", one)
            push(p, "asset", "Loan maturity", snap.get("maturity date"))
            for row in pl.get("permits") or []:
                # A closed permit, or one that lapsed over a year ago, is history, not work.
                if not isinstance(row, dict) or _P_DONE.search(_pv(row, _P_STATUS)):
                    continue
                d = _day(_pv(row, _P_EXP))
                if d is not None and (today - d).days <= 365:
                    push(p, "permits", "Permit expiration", d, _pv(row, _P_TYPE) or _pv(row, _P_NUM))
        else:
            push(p, "asset", "Registration expiration", pl.get("regExpiration") or snap.get("registration expiration"))
            nxt = _next_service(pl.get("nextServiceDate") or snap.get("next service due"), service.get(p.id) or [],
                                kind == "vehicle")
            if nxt:
                push(p, "vservice", "Next service due", nxt[0], nxt[1])
    for r in recs:
        x = r.payload or {}
        for field, what, names in RECORD_DATES.get(r.collection, ()):
            push(pool[r.property_id], r.collection, what, x.get(field), next((x[n] for n in names if x.get(n)), ""))
    ahead = sorted((i for i in items if i["days"] >= 0), key=lambda i: (i["date"], i["asset"].casefold(), i["what"]))
    behind = sorted((i for i in items if i["days"] < 0), key=lambda i: (-i["days"], i["asset"].casefold(), i["what"]))
    items = ahead + behind
    page, more = _page(items, args, PAGE_MAX)
    return {"today": today.isoformat(), "through": until.isoformat(), "total": len(items),
            "pastDue": sum(1 for i in items if i["days"] < 0), "dates": page, "next_offset": more,
            "note": "What is coming up leads, soonest first; what is past due follows, the most recent first. `days` is "
                    "counted from today; below zero is past due. A date that cannot be read is left out."}


RUN = {"find_properties": find_properties, "get_property": get_property, "property_records": property_records,
       "property_dates": property_dates}
