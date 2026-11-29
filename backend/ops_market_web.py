"""Operations: the market for one of our unit types, web price against web
price (Neil, 11/29/2026: "the market" is the competitors' WEB price, weighted
by the weights set in Cubby, with the price after the special beside it; when
a competitor lists several matching units, the LOWEST stands for it).

Why this module exists beside ops_market / ops_cma (which it does not touch):
  - they compare our web rate with a competitor's IN-STORE price, and on the
    feed of 11/2026 the web price ran 76% to 88% of in-store;
  - the StorTrack import keeps one price per size and kind per day, so of a
    competitor's several listings one survives by chance (103 of 493 size and
    kind combinations on 11/28/2026, 21% apart on average).
Here every listing counts, and the rule for each step is written down:

  1. A competitor's listings are those of ITS OWN newest day (Cubby's rule for
     the feed: stores are collected on different days, and a store whose
     newest day lacks a size has no price for that size - an older day's price
     is never borrowed). A store not collected in FRESH_DAYS is left out.
  2. A listing matches our unit type by size (10 x 20 = 20 x 10) and by kind:
     parking against parking, storage against storage; and, for storage,
     climate control and drive-up access must agree wherever BOTH sides say.
     A competitor that has the size only in another kind is never mixed in;
     it is listed under `otherKinds` so a screen can say so.
  3. A competitor's price is its LOWEST matching web price that day - the
     "starting at" price a shopper sees - with its range kept beside it.
  4. The market is the WEIGHTED median of those prices: High counts 3,
     Moderate 2, Low 1 (Neil, 11/29/2026); a competitor weighted None is
     shown but does not count. A competitor with no weight counts as
     Moderate, Cubby's own default for a tracked competitor.
  5. The price after the special (ops_specials) is worked out per competitor
     on that same listing, and its weighted median is `netMedian`.

NOT WIRED IN (Neil, 11/29/2026: build, do not activate until his written
permission). Nothing imports this module yet.

Pure functions; money is integer cents.
"""
from __future__ import annotations

from datetime import date, timedelta

import ops_market
import ops_specials
import ops_stortrack

FRESH_DAYS = 30
WEIGHTS = {"HIGH": 3, "MODERATE": 2, "LOW": 1, "NONE": 0}
DEFAULT_WEIGHT = "MODERATE"


def weight_of(value) -> str:
    w = str(value or "").strip().upper()
    return w if w in WEIGHTS else DEFAULT_WEIGHT


def listing(row: dict) -> dict | None:
    """One warehouse row (cubby_warehouse.STOR_TRACK_COLUMNS) as a listing, or
    None when it cannot be compared: no facility, store, day, size or web
    price. Unlike ops_stortrack.normalize, the web price is never replaced by
    the in-store one."""
    fid = str(row.get("facility_id") or "").strip()
    name = " ".join(str(row.get("store_name") or "").split())
    day = ops_stortrack._day(row.get("date_collected"))
    width, depth = ops_stortrack._dims(row)
    web = ops_stortrack._cents(row.get("online_price"))
    if not (fid and name and day and width and depth and web):
        return None
    space = " ".join(str(row.get("space_type") or "").split())[:60]
    return {
        "facility_id": fid, "store": ops_stortrack.store_key(name, row.get("address"), row.get("zip")),
        "name": name[:120], "day": day, "width": width, "depth": depth,
        "parking": bool(ops_stortrack._PARKING.search(space)), "space_type": space,
        "climate": ops_stortrack._flag(row.get("climate_controlled")),
        "drive_up": ops_stortrack._flag(row.get("drive_up")),
        "web_cents": web, "regular_cents": ops_stortrack._cents(row.get("regular_price")),
        "promo": " ".join(str(row.get("promo") or "").split())[:200],
        "weight": weight_of(row.get("competitor_weight")),
    }


def our_drive_up(name: str):
    """True / False when our unit type's name says how it is reached, None
    when it does not ("Storage - Drive-Up", "Storage - Interior, Lower")."""
    n = (name or "").lower()
    if "drive-up" in n or "drive up" in n or "driveup" in n:
        return True
    if "interior" in n or "elevator" in n or "upper" in n or "indoor" in n:
        return False
    return None


def fit(unit_type: dict, item: dict) -> str:
    """"" = a different size or market; "match" = like for like; "other" =
    our size and market, but a different kind of storage unit."""
    parking = bool(unit_type.get("parking"))
    if not unit_type.get("width") or not unit_type.get("depth") or parking != bool(item.get("parking")):
        return ""
    if ops_market.size_key(unit_type["width"], unit_type["depth"], parking) != \
            ops_market.size_key(item.get("width"), item.get("depth"), parking):
        return ""
    if parking:
        return "match"
    # Cubby's own "Climate controlled" feature, when the caller has it, beats the name.
    climate = unit_type.get("climate")
    if climate is None:
        climate = ops_market.unit_climate(unit_type.get("name"))
    drive_up = unit_type.get("drive_up")
    if drive_up is None:
        drive_up = our_drive_up(unit_type.get("name"))
    for ours, theirs in ((climate, item.get("climate")), (drive_up, item.get("drive_up"))):
        if ours is not None and theirs is not None and bool(ours) != bool(theirs):
            return "other"
    return "match"


def weighted_median(pairs: list[tuple[int, int]]) -> int | None:
    """The weighted median of (price in cents, weight). Weight 0 does not
    count. When the weights split exactly in half between two prices, their
    midpoint (a tie on the half cent rounds up). Whole-number math only."""
    live = sorted((int(p), int(w)) for p, w in pairs if w and int(w) > 0)
    total = sum(w for _, w in live)
    if not total:
        return None
    seen = 0
    for i, (price, w) in enumerate(live):
        seen += w
        if seen * 2 > total:
            return price
        if seen * 2 == total:
            return (price + live[i + 1][0] + 1) // 2
    return live[-1][0]


def _newest_day(listings: list[dict], today: date) -> dict[str, str]:
    """{store: its newest collected day}, over ALL its listings, stores not
    collected in FRESH_DAYS (or dated in the future) left out."""
    cutoff, tomorrow = (today - timedelta(days=FRESH_DAYS)).isoformat(), (today + timedelta(days=1)).isoformat()
    newest: dict[str, str] = {}
    for it in listings:
        if it["day"] <= tomorrow and it["day"] > newest.get(it["store"], ""):
            newest[it["store"]] = it["day"]
    return {s: d for s, d in newest.items() if d >= cutoff}


def _row(lowest: dict, items: list[dict], stay_months: int) -> dict:
    special = ops_specials.parse(lowest["promo"])
    net = ops_specials.net_effective(lowest["web_cents"], special, stay_months, lowest.get("regular_cents"))
    return {
        "store": lowest["store"], "competitor": lowest["name"], "weight": lowest["weight"],
        "counts": WEIGHTS[lowest["weight"]] > 0, "day": lowest["day"],
        "webCents": lowest["web_cents"], "webHighCents": max(i["web_cents"] for i in items),
        "listings": len(items), "regularCents": lowest.get("regular_cents"),
        "special": special["text"], "netCents": net["cents"], "netClear": net["clear"] or not special["text"],
        "applied": net["applied"], "inWebPrice": net["inWebPrice"], "notApplied": net["notApplied"],
        "spaceType": lowest.get("space_type") or "", "climate": lowest.get("climate"), "driveUp": lowest.get("drive_up"),
    }


def market(unit_type: dict, listings: list[dict], today: date, stay_months: int = ops_specials.DEFAULT_STAY) -> dict:
    """The market for one of our unit types from one facility's listings.

    unit_type  {"name", "width", "depth", "parking"} (cubby.summarize_facility),
               plus "climate" / "drive_up" True / False when Cubby's features
               say so (ops_pricing_review.unit_type)
    listings   `listing(...)` dicts for the SAME facility, any days

    {"competitors", "count", "low", "high", "median", "netMedian", "specials",
     "otherKinds", "newestDay", "oldestDay"} - `competitors` cheapest first;
    `count`, `low`, `high` and the medians are over the competitors that
    count (weight above None)."""
    newest = _newest_day(listings, today)
    matched: dict[str, list[dict]] = {}
    other: dict[str, list[dict]] = {}
    for it in listings:
        if newest.get(it["store"]) != it["day"]:
            continue
        kind = fit(unit_type, it)
        if kind:
            (matched if kind == "match" else other).setdefault(it["store"], []).append(it)
    rows = []
    for items in matched.values():
        lowest = min(items, key=lambda i: (i["web_cents"], i.get("regular_cents") or 0, i.get("space_type") or ""))
        rows.append(_row(lowest, items, stay_months))
    rows.sort(key=lambda r: (r["webCents"], r["competitor"], r["store"]))
    counted = [r for r in rows if r["counts"]]
    others = []
    for store, items in other.items():
        if store in matched:
            continue
        lowest = min(items, key=lambda i: (i["web_cents"], i.get("space_type") or ""))
        others.append({"store": store, "competitor": lowest["name"], "webCents": lowest["web_cents"],
                       "spaceType": lowest.get("space_type") or "", "climate": lowest.get("climate"),
                       "driveUp": lowest.get("drive_up"), "day": lowest["day"]})
    others.sort(key=lambda r: (r["webCents"], r["competitor"], r["store"]))
    return {
        "competitors": rows, "count": len(counted),
        "low": min((r["webCents"] for r in counted), default=None),
        "high": max((r["webCents"] for r in counted), default=None),
        "median": weighted_median([(r["webCents"], WEIGHTS[r["weight"]]) for r in counted]),
        "netMedian": weighted_median([(r["netCents"], WEIGHTS[r["weight"]]) for r in counted if r["netCents"]]),
        "specials": sum(1 for r in counted if r["special"]),
        "otherKinds": others,
        "newestDay": max((r["day"] for r in rows), default=""),
        "oldestDay": min((r["day"] for r in rows), default=""),
    }


def position(our_web_cents: int | None, m: dict) -> dict:
    """Where our web rate sits in that market: {"vsMedianPct", "rank",
    "of"}. rank 1 = the cheapest; competitors at our price rank after us."""
    if not our_web_cents or not m.get("count") or not m.get("median"):
        return {"vsMedianPct": None, "rank": None, "of": m.get("count") or 0}
    ours = int(our_web_cents)
    cheaper = sum(1 for r in m["competitors"] if r["counts"] and r["webCents"] < ours)
    return {"vsMedianPct": round((ours - m["median"]) / m["median"] * 100, 1), "rank": cheaper + 1, "of": m["count"] + 1}
