"""What secures a loan (Neil, 12/31/2026) - Accounting > Loans.

"It should say the borrower first ... and then the assets that are
collateralized and then the lender and the loan number." The assets are
properties, vehicles and equipment of Asset Management (Neil, 12/31/2026: "it
could be a vehicle loan with the vehicle as collateral - not just a property
asset"), picked under Edit Loan and kept beside the loan as their ids (`accounting_loan_settings.collateral`). None = nobody has
said; [] = said to be unsecured.

Until somebody says, the properties the borrower OWNS are offered, by rules:
the loan number typed on the property, else its owner's name (or its ledger
entity) being the borrower. That is ownership, not collateral: the screen
says so and a person confirms it - nothing here is saved by itself. A loan
that names a vehicle's make ("First Bank - Tesla Loan") is offered that vehicle,
and never the borrower's house.

A private asset's name is shown to nobody who may not see private assets; for
them it is counted (`collateralHidden`) and a save keeps it.
"""
import re

import models
import property_links
from loan_term_suggest import snapshot_value

MAX_ASSETS = 40
KINDS = ("property", "vehicle", "equipment")
_VEHICLE_LOAN = re.compile(r"\b(auto|automobile|car|truck|vehicle)s?\b", re.I)
_KIND_WORDS = {"llc", "ll", "inc", "incorporated", "corp", "corporation", "co", "company", "ltd", "limited", "partnership", "lp", "llp", "private", "pvt", "the", "and"}
_SAME = {"investment": "inv", "investments": "inv", "invest": "inv"}


class CollateralError(ValueError):
    """What was sent cannot be kept; the message is for the person."""


def owner_key(name) -> str:
    """A company name reduced to the words that tell it apart - the server's
    copy of asset/lib/ledgerMatch.js ownerKey, keep in step."""
    t = re.sub(r"^(\s*\([^)]*\)\s*)+", " ", str(name or "").lower()).replace("&", " ")
    t = re.sub(r"([a-z])(\d)", r"\1 \2", t)
    t = re.sub(r"(\d)([a-z])", r"\1 \2", t)
    words = (_SAME.get(w, w) for w in re.sub(r"[^a-z0-9]+", " ", t).split())
    return " ".join(w for w in words if w not in _KIND_WORDS)


def _digits(v) -> str:
    return re.sub(r"\D", "", str(v or ""))


def _is_building(name: str) -> bool:
    """A parcel is filed under its number ("344331002", "R606430"): not what a person calls the asset."""
    return bool(re.search(r"[A-Za-z]{3,}", name or ""))


def stored_ids(setting) -> "list | None":
    v = (setting or {}).get("collateral")
    return [str(x) for x in v if x] if isinstance(v, list) else None


def detail(prop) -> str:
    """What tells one vehicle or machine from another: "2025 Sorento, VIN ending 123456"."""
    pl, kind = prop.payload or {}, property_links.asset_kind(prop)
    if kind == "property":
        return ""
    model = str(pl.get("model") or "").strip()
    if model.lower() in property_links.display_name(prop).lower():
        model = ""
    what = " ".join(x for x in (str(pl.get("yearBuilt") or "").strip(), model) if x)
    number = str(pl.get("vin" if kind == "vehicle" else "serialNumber") or "").strip()
    return ", ".join(x for x in (what, number and f"{'VIN' if kind == 'vehicle' else 'serial number'} ending {number[-6:]}") if x)


def vehicles_named(loan: dict, vehicles: list) -> "list | None":
    """The vehicles a vehicle loan is offered, or None when the loan does not read as one.
    It names a make: the borrower's of that make, else the only one of it there is (a car
    a company pays for and a person owns). It only says "auto loan": the borrower's own."""
    text = f"{loan.get('glTitle') or ''} {loan.get('lender') or ''}"
    said = set(re.findall(r"[a-z]+", text.lower()))
    made = [v for v in vehicles if str(v.get("make") or "").strip().lower() in said]
    if not made and not _VEHICLE_LOAN.search(text):
        return None
    key = owner_key(loan.get("entityName"))
    own = [v for v in made or vehicles if len(key) >= 4 and owner_key(v.get("owner")) == key]
    return own or (made if len(made) == 1 else [])


def suggest(loan: dict, props: list) -> list:
    """The assets offered, best tie first: the vehicle a vehicle loan names, else
    the properties the borrower owns. `props`: [{id, name, owner, entityCode,
    loanNumber, kind, make}]. Only for money borrowed from a lender."""
    if loan.get("kind") == "given" or loan.get("internal") or loan.get("lineOfCredit") or loan.get("closed"):
        return []
    numbers = {d for d in (_digits(x) for x in re.split(r"[,\s]+|(?<=\d{6})-(?=\d{6})", str(loan.get("loanNo") or ""))) if len(d) >= 6}
    whole = _digits(loan.get("loanNo"))
    if len(whole) >= 6:
        numbers.add(whole)
    hit = [p for p in props if _digits(p.get("loanNumber")) in numbers and _is_building(p["name"])]
    if hit:
        return hit
    named = vehicles_named(loan, [p for p in props if p.get("kind") == "vehicle"])
    if named is not None:
        return named
    props = [p for p in props if p.get("kind", "property") == "property"]
    code, key = str(loan.get("entityCode") or ""), owner_key(loan.get("entityName"))
    return [p for p in props if _is_building(p["name"])
            and ((code and p.get("entityCode") == code) or (len(key) >= 4 and owner_key(p.get("owner")) == key))]


def attach(db, rows: list, settings: dict, user: dict) -> list:
    """`rows` (the loans review) with what secures each, as THIS caller may see it."""
    props = db.query(models.PropertyAsset).all()
    allowed = property_links.asset_scope(db, user)
    reader = property_links.is_asset_reader(db, user)
    by_id = {p.id: p for p in props}
    offered = [{"id": p.id, "name": property_links.display_name(p), "owner": (p.payload or {}).get("entity"), "entityCode": str((p.payload or {}).get("entityCode") or "").strip(),
                "loanNumber": snapshot_value(p.payload or {}, "Loan Number", "Loan #"),
                "kind": property_links.asset_kind(p), "make": (p.payload or {}).get("make"), "detail": detail(p)}
               for p in props if reader and property_links.is_listed(p, user, allowed=allowed, kinds=KINDS)]
    offered.sort(key=lambda p: p["name"].lower())
    for r in rows:
        ids = stored_ids(settings.get(str(r.get("id"))))
        there = [by_id[i] for i in ids or [] if i in by_id and not (by_id[i].payload or {}).get("deleted")]
        seen = [p for p in there if property_links.viewable(p, user)]
        r["collateral"] = [{"id": p.id, "name": property_links.display_name(p), "kind": property_links.asset_kind(p), "detail": detail(p) if reader else "", "open": reader and property_links.in_scope(p, allowed)} for p in seen]
        r["collateralRecorded"] = ids is not None
        r["collateralHidden"] = len(there) - len(seen)
        r["collateralSuggested"] = [{"id": p["id"], "name": p["name"], "kind": p["kind"], "detail": p["detail"],
                                      "owner": "" if p["kind"] == "property" or owner_key(p["owner"]) == owner_key(r.get("entityName")) else str(p["owner"] or "")} for p in suggest(r, offered)] if ids is None else []
    return rows


def choices(db, user: dict) -> list:
    """The assets this caller may put on a loan: properties, then vehicles, then equipment."""
    allowed = property_links.asset_scope(db, user)
    out = []
    for p in db.query(models.PropertyAsset).all():
        if property_links.is_listed(p, user, allowed=allowed, kinds=KINDS):
            pl = p.payload or {}
            out.append({"id": p.id, "name": property_links.display_name(p), "kind": property_links.asset_kind(p), "detail": detail(p),
                        "owner": str(pl.get("entity") or ""), "city": str(pl.get("city") or ""), "state": str(pl.get("state") or "")})
    return sorted(out, key=lambda a: (KINDS.index(a["kind"]), a["name"].lower()))


def _unseen(db, setting, user: dict) -> list:
    """The assets kept on the loan that this caller may not see."""
    ids = stored_ids(setting) or []
    rows = {p.id: p for p in db.query(models.PropertyAsset).filter(models.PropertyAsset.id.in_(ids)).all()} if ids else {}
    return [i for i in ids if i in rows and not property_links.viewable(rows[i], user)]


def clean(db, value, setting, user: dict) -> "list | None":
    """The ids to keep. None = back to "nobody has said" - unless an asset the
    caller cannot see is on the loan. An asset the caller
    cannot see stays when they save the rest; one they could not have picked is refused."""
    if value is None:
        value = []          # the last one they can see was unticked: what they cannot see stays
        if not _unseen(db, setting, user):
            return None
    if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
        raise CollateralError("The collateral was not understood.")
    before = stored_ids(setting) or []
    want = list(dict.fromkeys(x.strip() for x in value if x.strip()))
    rows = {p.id: p for p in db.query(models.PropertyAsset).filter(models.PropertyAsset.id.in_(set(want) | set(before))).all()}
    allowed = property_links.asset_scope(db, user)
    for i in want:
        if i not in before and not property_links.is_listed(rows.get(i), user, allowed=allowed, kinds=KINDS):
            raise CollateralError("One of the assets picked is not in Asset Management any more - pick it again.")
    hidden = [i for i in before if i in rows and i not in want and not property_links.viewable(rows[i], user)]
    out = want + hidden
    if len(out) > MAX_ASSETS:
        raise CollateralError(f"A loan can carry up to {MAX_ASSETS} assets.")
    return out
