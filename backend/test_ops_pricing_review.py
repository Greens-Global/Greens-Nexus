"""One line per unit type for the pricing review (ops_pricing_review.py), on
the two real 10 x 10 pricing groups of Greens Storage Escondido with their
Cubby features as synced on 11/29/2026, against the real competitor listings
of 11/27 - 11/28/2026. Every expected figure is worked by hand.

Pure functions, no database. Run alone: python -m pytest test_ops_pricing_review.py
"""
from datetime import date

import ops_pricing_review as pr
import test_ops_market_web as feed  # pure fixtures: the real Escondido listings

TODAY = date(2026, 11, 29)

INTERIOR = {"pricing_group_id": "pg_interior", "name": "10' x 10' Storage - Interior, Lower", "width": 10, "depth": 10,
            "parking": False, "vehicle_storage": False, "climate": True,
            "standard_cents": 16400, "web_cents": 16400, "walk_in_cents": 16400,
            "features": ["Climate controlled", "Enclosed steel walls", "Ground floor", "Facility gate", "Roll-up door",
                         "Lock & key", "Indoor", "Storage only", "Not drive-up"]}
DRIVE_UP = {"pricing_group_id": "pg_driveup", "name": "10' x 10' Storage - Drive-Up", "width": 10, "depth": 10,
            "parking": False, "vehicle_storage": False, "climate": False,
            "standard_cents": 29900, "web_cents": 29900, "walk_in_cents": 29900,
            "features": ["Enclosed steel walls", "Ground floor", "Facility gate", "Outdoor", "Roll-up door",
                         "Lock & key", "Not climate controlled", "Storage only", "Drive-up"]}
COUNTS = {INTERIOR["name"]: {"total": 196, "rented": 196, "vacant": 0, "unavailable": 0},
          DRIVE_UP["name"]: {"total": 6, "rented": 4, "vacant": 2, "unavailable": 0}}


def test_a_unit_type_is_described_from_cubbys_features():
    ut = pr.unit_type(INTERIOR, COUNTS[INTERIOR["name"]])
    assert (ut["climate"], ut["drive_up"], ut["parking"]) == (True, False, False)
    assert (ut["total"], ut["rented"], ut["vacant"], ut["offline"]) == (196, 196, 0, 0)
    du = pr.unit_type(DRIVE_UP)
    assert (du["climate"], du["drive_up"], du["total"]) == (False, True, 0)
    # No feature says: the name is the fallback, then "not said".
    assert pr.unit_type({**DRIVE_UP, "features": []})["drive_up"] is True
    assert pr.unit_type({**INTERIOR, "features": [], "name": "10' x 10' Storage"})["drive_up"] is None
    # "Not drive-up" wins over a name that says otherwise.
    assert pr.unit_type({**DRIVE_UP, "features": ["Not drive-up"]})["drive_up"] is False
    lot = pr.unit_type({"name": "10' x 20' Parking - Asphalt, Drive-In", "width": 10, "depth": 20, "parking": True,
                        "climate": False, "features": ["Parking", "Drive-up"]})
    assert (lot["parking"], lot["climate"], lot["drive_up"]) == (True, None, None)


def test_the_interior_line_by_hand():
    r = pr.row(pr.unit_type(INTERIOR, COUNTS[INTERIOR["name"]]), feed.listings(), TODAY)
    # The plan: 196 of 196 rented is at or above 97%, so standard + 10% = $180.40 -> $180.50.
    assert r["planKey"] == "storage" and r["plan"]["webCents"] == 18050 and r["planChangeCents"] == 1650
    # The market, climate controlled and not drive-up only: SmartStop 114 (2), El Norte 142.50 (3),
    # StorQuest 145 (2), Montiel 169.50 (2), Storage Outlet 185 (1). Half the weight falls between
    # $142.50 and $145.00.
    m = r["market"]
    assert [(c["competitor"][:9], c["webCents"], c["weight"]) for c in m["competitors"]] == [
        ("SmartStop", 11400, "MODERATE"), ("CubeSmart", 14250, "HIGH"), ("StorQuest", 14500, "MODERATE"),
        ("CubeSmart", 16950, "MODERATE"), ("Storage O", 18500, "LOW")]
    assert (m["count"], m["low"], m["high"], m["median"]) == (5, 11400, 18500, 14375)
    # After specials only StorQuest moves (first month free: 11 x 145 / 12 = $132.92).
    assert m["netMedian"] == 14250
    assert r["marketThin"] is False
    assert r["position"] == {"vsMedianPct": 14.1, "rank": 4, "of": 6}
    # Prime (not climate controlled) and Extra Space (drive-up) have the size in another kind.
    assert sorted(o["competitor"][:5] for o in m["otherKinds"]) == ["Extra", "Prime"]


def test_the_drive_up_line_by_hand():
    r = pr.row(pr.unit_type(DRIVE_UP, COUNTS[DRIVE_UP["name"]]), feed.listings(), TODAY)
    # 4 of 6 rented (66.7%) is at or above 40%: standard - 5% = $284.05 -> $284.00. Six units is "more than 5".
    assert r["plan"]["applies"] and r["plan"]["webCents"] == 28400 and r["planChangeCents"] == -1500
    assert [(c["competitor"][:5], c["webCents"]) for c in r["market"]["competitors"]] == [("Prime", 13400), ("Extra", 19100)]
    assert r["market"]["median"] == 13400 and r["position"] == {"vsMedianPct": 123.1, "rank": 3, "of": 3}


def test_a_thin_market_is_not_read():
    one = [x for x in feed.listings() if x["name"].startswith("Prime")]
    r = pr.row(pr.unit_type(DRIVE_UP, COUNTS[DRIVE_UP["name"]]), one, TODAY)
    assert r["market"]["count"] == 1 and r["marketThin"] is True
    assert r["position"] == {"vsMedianPct": None, "rank": None, "of": 1}
    assert r["plan"]["applies"]          # the plan does not depend on the market


def test_the_sell_rate_is_the_web_rate_else_the_standard_rate():
    assert pr.sell_cents(pr.unit_type({**INTERIOR, "web_cents": 15000})) == 15000
    assert pr.sell_cents(pr.unit_type({**INTERIOR, "web_cents": None})) == 16400
    r = pr.row(pr.unit_type({**INTERIOR, "web_cents": 15000}, COUNTS[INTERIOR["name"]]), feed.listings(), TODAY)
    assert r["sellCents"] == 15000 and r["planChangeCents"] == 3050      # the plan still starts from standard
    small = pr.row(pr.unit_type(INTERIOR, {"total": 5, "rented": 5}), feed.listings(), TODAY)
    assert small["plan"]["applies"] is False and small["planChangeCents"] is None


def test_build_orders_the_lines_and_sums_them():
    lot = {"pricing_group_id": "pg_lot", "name": "10' x 20' Parking - Asphalt", "width": 10, "depth": 20,
           "parking": True, "climate": False, "standard_cents": 9000, "web_cents": None, "features": ["Parking"]}
    small = {**INTERIOR, "pricing_group_id": "pg_small", "name": "5' x 5' Storage - Interior", "width": 5, "depth": 5}
    empty = {**INTERIOR, "pricing_group_id": "pg_none", "name": "Retired Type"}
    twin = {**DRIVE_UP, "pricing_group_id": "pg_twin"}
    counts = {**COUNTS, lot["name"]: {"total": 10, "rented": 9, "vacant": 1},
              small["name"]: {"total": 3, "rented": 3}}
    out = pr.build([lot, DRIVE_UP, INTERIOR, small, empty], counts, feed.listings(), TODAY)
    assert [r["name"] for r in out["rows"]] == [small["name"], DRIVE_UP["name"], INTERIOR["name"], lot["name"]]
    assert out["summary"] == {"unitTypes": 4, "units": 215, "rented": 212, "withMarket": 2, "aboveMarket": 2,
                              "belowMarket": 0, "planRaises": 2, "planLowers": 1, "leftToAPerson": 1, "ambiguous": []}
    # The parking lot: 9 of 10 is 90%, so the parking plan gives standard + 10% = $99.00.
    assert out["rows"][-1]["planKey"] == "parking" and out["rows"][-1]["plan"]["webCents"] == 9900
    # A plan chosen for a unit type by name.
    eco = pr.build([INTERIOR], COUNTS, feed.listings(), TODAY, {INTERIOR["name"]: "storage_economy"})
    assert eco["rows"][0]["planKey"] == "storage_economy" and eco["rows"][0]["plan"]["webCents"] == 16400
    # Two pricing groups with one name cannot be told apart on the rent roll: skipped and named.
    dup = pr.build([DRIVE_UP, twin, INTERIOR], COUNTS, feed.listings(), TODAY)
    assert [r["name"] for r in dup["rows"]] == [INTERIOR["name"]] and dup["summary"]["ambiguous"] == [DRIVE_UP["name"]]
