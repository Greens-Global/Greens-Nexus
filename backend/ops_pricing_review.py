"""Operations pricing: one line per unit type for the pricing review - what
we charge, how full we are, what the rate plan says and where the market is
(Neil, 11/29/2026).

This is the join of the three pieces built before it, and nothing else:
  ops_rate_plans   the web rate Miranda's plan gives for the occupancy
  ops_market_web   the competitors' web prices, like for like, weighted
  ops_specials     the price after each competitor's special
A unit type is described from CUBBY'S OWN FEATURES on the pricing group
("Climate controlled" / "Not climate controlled", "Drive-up" / "Not
drive-up"), which Nexus already keeps on cubby_pricing_groups; the name is
only the fallback. On 11/29/2026 that mattered: "10' x 10' Storage -
Interior, Lower" at Escondido is climate controlled by its features, which
its name does not say.

The plan and the market are shown SIDE BY SIDE and never blended: the plan
looks only at our occupancy, the market only at competitors. A unit type that
is full and above the market (Escondido 10 x 10) is exactly where reading one
without the other goes wrong.

NOT WIRED IN (Neil, 11/29/2026: build, do not activate until his written
permission). Nothing imports this module yet; it reads no database and
proposes nothing to Cubby.

Pure functions; money is integer cents.
"""
from __future__ import annotations

from datetime import date

import ops_market_web
import ops_rate_plans

MIN_COMPETITORS = 2        # fewer than this and the market is too thin to read (ops_cma.MIN_COMPS)


def _feature_flag(features, yes: str, no: str):
    feats = {str(f).strip().lower() for f in (features or [])}
    if no in feats:
        return False
    if yes in feats:
        return True
    return None


def unit_type(group: dict, counts: dict | None = None) -> dict:
    """One of our unit types from its Cubby pricing group and its unit counts.

    group   the columns of cubby_pricing_groups as a dict (name, width, depth,
            parking, vehicle_storage, climate, features, standard_cents,
            web_cents, walk_in_cents, pricing_group_id)
    counts  {"total", "rented", "vacant", "unavailable"} from the rent roll
            (cubby.summarize_facility's unit type); missing = no units"""
    counts = counts or {}
    name = (group.get("name") or "").strip()
    parking = bool(group.get("parking") or group.get("vehicle_storage"))
    drive_up = None if parking else _feature_flag(group.get("features"), "drive-up", "not drive-up")
    if drive_up is None and not parking:
        drive_up = ops_market_web.our_drive_up(name)
    return {
        "name": name, "pricingGroupId": group.get("pricing_group_id") or "",
        "width": float(group.get("width") or 0), "depth": float(group.get("depth") or 0), "parking": parking,
        "climate": None if parking else group.get("climate"), "drive_up": drive_up,
        "standardCents": group.get("standard_cents"), "webCents": group.get("web_cents"),
        "walkInCents": group.get("walk_in_cents"),
        "total": int(counts.get("total") or 0), "rented": int(counts.get("rented") or 0),
        "vacant": int(counts.get("vacant") or 0), "offline": int(counts.get("unavailable") or 0),
    }


def sell_cents(ut: dict) -> int | None:
    """What a new customer pays online: the web rate, else the standard rate
    (Cubby falls back to it when no web rate is set)."""
    return ut["webCents"] if ut.get("webCents") is not None else ut.get("standardCents")


def row(ut: dict, listings: list[dict], today: date, plan_key: str = "") -> dict:
    """One unit type's line. `plan_key` "" = the standard plan for its kind
    (which pricing groups are Economy or Premium is on hold - ops_rate_plans)."""
    key = plan_key or ops_rate_plans.default_plan(ut["parking"])
    sell = sell_cents(ut)
    plan = ops_rate_plans.web_rate(key, ut.get("standardCents"), ut["rented"], ut["total"])
    market = ops_market_web.market(ut, listings, today)
    thin = market["count"] < MIN_COMPETITORS
    return {
        **ut, "sellCents": sell, "planKey": key, "plan": plan,
        "planChangeCents": plan["webCents"] - sell if plan["applies"] and sell else None,
        "market": market, "marketThin": thin,
        "position": ops_market_web.position(sell, market) if not thin else
        {"vsMedianPct": None, "rank": None, "of": market["count"]},
    }


def build(groups: list[dict], counts_by_name: dict[str, dict], listings: list[dict], today: date,
          plans_by_name: dict[str, str] | None = None) -> dict:
    """Every unit type of one facility: {"rows", "summary"}. Storage first,
    then parking, each smallest first. A pricing group name that appears twice
    is skipped and named under summary["ambiguous"]: its units cannot be told
    apart on the rent roll."""
    plans_by_name = plans_by_name or {}
    seen: dict[str, int] = {}
    for g in groups:
        n = (g.get("name") or "").strip()
        seen[n] = seen.get(n, 0) + 1
    rows = []
    for g in groups:
        n = (g.get("name") or "").strip()
        if seen[n] > 1:
            continue
        ut = unit_type(g, counts_by_name.get(n))
        if not ut["total"]:
            continue
        rows.append(row(ut, listings, today, plans_by_name.get(n, "")))
    rows.sort(key=lambda r: (r["parking"], r["width"] * r["depth"] or 1e9, r["name"]))
    return {"rows": rows, "summary": {
        "unitTypes": len(rows),
        "units": sum(r["total"] for r in rows), "rented": sum(r["rented"] for r in rows),
        "withMarket": sum(1 for r in rows if not r["marketThin"]),
        "aboveMarket": sum(1 for r in rows if (r["position"]["vsMedianPct"] or 0) > 0),
        "belowMarket": sum(1 for r in rows if (r["position"]["vsMedianPct"] or 0) < 0),
        "planRaises": sum(1 for r in rows if (r["planChangeCents"] or 0) > 0),
        "planLowers": sum(1 for r in rows if (r["planChangeCents"] or 0) < 0),
        "leftToAPerson": sum(1 for r in rows if not r["plan"]["applies"]),
        "ambiguous": sorted(n for n, c in seen.items() if c > 1),
    }}
