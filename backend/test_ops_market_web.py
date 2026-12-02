"""The web-against-web market (ops_market_web.py), on the real 10 x 10
listings StorTrack carried around Greens Storage Escondido on 11/27 and
11/28/2026, with every expected figure worked by hand.

Pure functions, no database. Run alone: python -m pytest test_ops_market_web.py
"""
from datetime import date

import ops_market_web as mw

TODAY = date(2026, 11, 29)
FAC = "fac_UvKP7sgZpMz"

# (store, address, zip, weight, day, climate, drive up, in-store, web, special)
FEED = [
    ("CubeSmart Self Storage of Escondido", "1531 Montiel Rd", "92026", "MODERATE", "2026-11-27", False, False, 162, 121.50, "25% Off"),
    ("CubeSmart Self Storage of Escondido", "1531 Montiel Rd", "92026", "MODERATE", "2026-11-27", False, False, 208, 124.80, "Half Off First Month & 40% Off"),
    ("CubeSmart Self Storage of Escondido", "1531 Montiel Rd", "92026", "MODERATE", "2026-11-27", True, False, 226, 169.50, "25% Off"),
    ("CubeSmart Self Storage of Escondido", "1531 Montiel Rd", "92026", "MODERATE", "2026-11-28", False, False, 162, 121.50, "25% Off"),
    ("CubeSmart Self Storage of Escondido", "1531 Montiel Rd", "92026", "MODERATE", "2026-11-28", False, False, 208, 124.80, "Half Off First Month & 40% Off"),
    ("CubeSmart Self Storage of Escondido", "1531 Montiel Rd", "92026", "MODERATE", "2026-11-28", True, False, 226, 169.50, "25% Off"),
    ("CubeSmart Self Storage of Escondido", "366 W El Norte Pkwy", "92026", "HIGH", "2026-11-27", False, False, 234, 140.40, "First Month Free & 40% Off"),
    ("CubeSmart Self Storage of Escondido", "366 W El Norte Pkwy", "92026", "HIGH", "2026-11-28", False, False, 234, 140.40, "First Month Free & 40% Off"),
    ("CubeSmart Self Storage of Escondido", "366 W El Norte Pkwy", "92026", "HIGH", "2026-11-28", True, False, 190, 142.50, "25% OFF"),
    ("CubeSmart Self Storage of Escondido", "366 W El Norte Pkwy", "92026", "HIGH", "2026-11-28", True, False, 313, 187.80, "First Month Free & 40% Off"),
    ("Extra Space", "28710 Champagne Blvd", "92026", "LOW", "2026-11-28", False, True, 240, 191, ""),
    ("Extra Space", "28710 Champagne Blvd", "92026", "LOW", "2026-11-28", False, True, 240, 208, ""),
    ("Extra Space", "28710 Champagne Blvd", "92026", "LOW", "2026-11-28", False, True, 240, 228, ""),
    ("Prime Storage - San Marcos E Mission Rd", "1510 East Mission Road", "92069", "MODERATE", "2026-11-28", False, False, 152, 117, ""),
    ("Prime Storage - San Marcos E Mission Rd", "1510 East Mission Road", "92069", "MODERATE", "2026-11-28", False, True, 174, 134, "First Month FREE"),
    ("SmartStop Self Storage - 852 Metcalf St", "852 Metcalf St", "92025", "MODERATE", "2026-11-27", True, False, 239, 120, "50% Savings!"),
    ("SmartStop Self Storage - 852 Metcalf St", "852 Metcalf St", "92025", "MODERATE", "2026-11-28", True, False, 229, 114, "50% Savings!"),
    ("Storage Outlet - Escondido", "1530 E Grand Ave", "92027", "LOW", "2026-11-27", True, False, 194, 184, ""),
    ("Storage Outlet - Escondido", "1530 E Grand Ave", "92027", "LOW", "2026-11-28", True, False, 195, 185, ""),
    ("Storage Outlet - Escondido", "1530 E Grand Ave", "92027", "LOW", "2026-11-28", True, False, 242, 232, ""),
    ("StorQuest Self Storage", "222 W Mission Avenue", "92025", "MODERATE", "2026-11-28", True, False, 145, 145, "FREE First Month!"),
]

INTERIOR = {"name": "10' x 10' Storage - Interior, Lower", "width": 10, "depth": 10, "parking": False}
DRIVE_UP = {"name": "10' x 10' Storage - Drive-Up", "width": 10, "depth": 10, "parking": False}


def raw(store, address, zip_code, weight, day, climate, drive_up, regular, web, promo, width=10, length=10,
        space="Unit"):
    return {"facility_id": FAC, "store_name": store, "address": address, "zip": zip_code,
            "competitor_weight": weight, "date_collected": day, "space_type": space, "size": f"{width}x{length}",
            "width": width, "length": length, "climate_controlled": climate, "drive_up": drive_up,
            "regular_price": regular, "online_price": web, "promo": promo}


def listings(rows=FEED):
    return [x for x in (mw.listing(raw(*r)) for r in rows) if x]


def by_name(m):
    return {(r["competitor"], r["store"].split("|")[1]): r for r in m["competitors"]}


def test_interior_market_by_hand():
    m = mw.market(INTERIOR, listings(), TODAY)
    # Lowest matching web price per competitor on its newest day, cheapest first.
    assert [(r["competitor"][:9], r["webCents"]) for r in m["competitors"]] == [
        ("SmartStop", 11400), ("Prime Sto", 11700), ("CubeSmart", 12150), ("CubeSmart", 14040),
        ("StorQuest", 14500), ("Storage O", 18500)]
    assert (m["count"], m["low"], m["high"]) == (6, 11400, 18500)
    # Weights 2, 2, 2 | 3, 2, 1: the weight splits in half between $121.50 and $140.40.
    assert m["median"] == 13095
    # After specials: 114, 117, 121.50, 128.70 (11 x 140.40 / 12), 132.92 (11 x 145 / 12), 185.
    assert [r["netCents"] for r in sorted(m["competitors"], key=lambda r: r["netCents"])] == [
        11400, 11700, 12150, 12870, 13292, 18500]
    assert m["netMedian"] == 12510
    assert m["specials"] == 4 and m["newestDay"] == "2026-11-28" == m["oldestDay"]
    # Extra Space has 10 x 10 only as drive-up: never mixed in, but named.
    assert [(o["competitor"], o["webCents"], o["driveUp"]) for o in m["otherKinds"]] == [("Extra Space", 19100, True)]


def test_each_competitor_row_says_what_was_done():
    rows = by_name(mw.market(INTERIOR, listings(), TODAY))
    montiel = rows[("CubeSmart Self Storage of Escondido", "1531 montiel rd")]
    assert montiel["listings"] == 3 and montiel["webHighCents"] == 16950 and montiel["regularCents"] == 16200
    # "25% Off" with web at 75% of in-store: already in the web price, so nothing more comes off.
    assert montiel["inWebPrice"] == ["25% off, length not stated"] and montiel["applied"] == []
    assert montiel["netCents"] == 12150 and montiel["netClear"] is True
    norte = rows[("CubeSmart Self Storage of Escondido", "366 w el norte pkwy")]
    assert norte["weight"] == "HIGH" and norte["applied"] == ["First month free"]
    assert norte["inWebPrice"] == ["40% off, length not stated"] and norte["netClear"] is True
    smart = rows[("SmartStop Self Storage - 852 Metcalf St", "852 metcalf st")]
    assert smart["webCents"] == 11400 and smart["day"] == "2026-11-28"       # the 11/27 price of $120 is gone
    assert smart["inWebPrice"] == ["50% off, length not stated"]             # 114 / 229 = 49.8%
    prime = rows[("Prime Storage - San Marcos E Mission Rd", "1510 e mission rd")]
    assert prime["listings"] == 1 and prime["special"] == "" and prime["netClear"] is True


def test_drive_up_market_by_hand():
    m = mw.market(DRIVE_UP, listings(), TODAY)
    assert [(r["competitor"][:5], r["webCents"], r["listings"], r["webHighCents"]) for r in m["competitors"]] == [
        ("Prime", 13400, 1, 13400), ("Extra", 19100, 3, 22800)]
    assert m["median"] == 13400                    # Prime counts 2, Extra Space 1
    assert m["netMedian"] == 12283                 # first month free on $134: 11 x 134 / 12
    assert len(m["otherKinds"]) == 5               # the five that have 10 x 10 only as interior or climate
    assert mw.position(29900, m) == {"vsMedianPct": 123.1, "rank": 3, "of": 3}


def test_position():
    m = mw.market(INTERIOR, listings(), TODAY)
    assert mw.position(16400, m) == {"vsMedianPct": 25.2, "rank": 6, "of": 7}
    assert mw.position(11400, m) == {"vsMedianPct": -12.9, "rank": 1, "of": 7}
    assert mw.position(None, m) == {"vsMedianPct": None, "rank": None, "of": 6}
    assert mw.position(16400, mw.market(INTERIOR, [], TODAY)) == {"vsMedianPct": None, "rank": None, "of": 0}


def test_a_store_whose_newest_day_lacks_the_size_has_no_price():
    rows = [r for r in FEED if not (r[0].startswith("StorQuest"))]
    rows.append(("StorQuest Self Storage", "222 W Mission Avenue", "92025", "MODERATE", "2026-11-27", True, False, 145, 145, ""))
    items = listings(rows) + [mw.listing(raw("StorQuest Self Storage", "222 W Mission Avenue", "92025", "MODERATE",
                                             "2026-11-28", True, False, 99, 89, "", width=5, length=10))]
    m = mw.market(INTERIOR, items, TODAY)
    assert "StorQuest Self Storage" not in [r["competitor"] for r in m["competitors"]]
    assert m["count"] == 5


def test_a_store_not_collected_lately_is_left_out():
    old = [("Old Barn Storage", "1 Main St", "92026", "HIGH", "2026-10-29", False, False, 100, 90, "")]
    assert mw.market(INTERIOR, listings(old), TODAY)["count"] == 0
    edge = [("Old Barn Storage", "1 Main St", "92026", "HIGH", "2026-10-30", False, False, 100, 90, "")]
    assert mw.market(INTERIOR, listings(edge), TODAY)["count"] == 1          # 30 days back still counts
    future = [("Old Barn Storage", "1 Main St", "92026", "HIGH", "2026-12-05", False, False, 100, 90, "")]
    assert mw.market(INTERIOR, listings(future), TODAY)["count"] == 0


def test_a_none_weight_is_shown_but_does_not_count():
    rows = [("A Storage", "1 A St", "92026", "NONE", "2026-11-28", False, False, 100, 50, ""),
            ("B Storage", "2 B St", "92026", "LOW", "2026-11-28", False, False, 100, 90, ""),
            ("C Storage", "3 C St", "92026", "", "2026-11-28", False, False, 120, 110, "")]
    m = mw.market(INTERIOR, listings(rows), TODAY)
    assert [(r["competitor"], r["counts"], r["weight"]) for r in m["competitors"]] == [
        ("A Storage", False, "NONE"), ("B Storage", True, "LOW"), ("C Storage", True, "MODERATE")]
    assert (m["count"], m["low"], m["high"], m["median"]) == (2, 9000, 11000, 11000)
    assert mw.position(10000, m) == {"vsMedianPct": -9.1, "rank": 2, "of": 3}


def test_weighted_median():
    assert mw.weighted_median([]) is None
    assert mw.weighted_median([(100, 0)]) is None
    assert mw.weighted_median([(100, 1)]) == 100
    assert mw.weighted_median([(100, 1), (200, 1)]) == 150
    assert mw.weighted_median([(100, 1), (201, 1)]) == 151               # 150.5 rounds up
    assert mw.weighted_median([(100, 1), (200, 1), (300, 1)]) == 200
    assert mw.weighted_median([(300, 1), (100, 3), (200, 1)]) == 100      # the High competitor carries it
    assert mw.weighted_median([(100, 2), (200, 0), (300, 2)]) == 200      # weight 0 is not there


def test_size_and_kind_matching():
    ten_by_twenty = {"name": "10' x 20' Storage - Drive-Up", "width": 10, "depth": 20, "parking": False}
    swapped = mw.listing(raw("S", "1 S St", "92026", "LOW", "2026-11-28", False, True, 300, 250, "", width=20, length=10))
    assert mw.fit(ten_by_twenty, swapped) == "match"
    assert mw.fit(INTERIOR, swapped) == ""
    parking = {"name": "10' x 20' Parking - Asphalt, Drive-In", "width": 10, "depth": 20, "parking": True}
    space = mw.listing(raw("S", "1 S St", "92026", "LOW", "2026-11-28", None, None, 120, 100, "", width=10, length=20,
                           space="Parking"))
    assert space["parking"] is True and mw.fit(parking, space) == "match" and mw.fit(ten_by_twenty, space) == ""
    assert mw.fit(parking, swapped) == ""
    # Climate control and access must agree only where both sides say.
    climate = mw.listing(raw("S", "1 S St", "92026", "LOW", "2026-11-28", True, False, 200, 150, ""))
    plain = mw.listing(raw("S", "1 S St", "92026", "LOW", "2026-11-28", False, False, 200, 150, ""))
    unknown = mw.listing(raw("S", "1 S St", "92026", "LOW", "2026-11-28", None, None, 200, 150, ""))
    assert mw.fit(DRIVE_UP, climate) == "other" and mw.fit(DRIVE_UP, unknown) == "match"
    assert mw.fit(INTERIOR, climate) == "match" == mw.fit(INTERIOR, plain)
    # Cubby's own feature, when given, beats the name.
    assert mw.fit({**INTERIOR, "climate": False}, climate) == "other"
    assert mw.fit({**INTERIOR, "climate": True}, plain) == "other"
    assert mw.fit({"name": "Mailbox", "width": 0, "depth": 0, "parking": False}, plain) == ""


def test_a_listing_needs_a_web_price():
    assert mw.listing(raw("S", "1 S St", "92026", "LOW", "2026-11-28", False, False, 200, None, "")) is None
    assert mw.listing(raw("S", "1 S St", "92026", "LOW", "2026-11-28", False, False, 200, 0, "")) is None
    ok = mw.listing(raw("S", "1 S St", "92026", "weird", "2026-11-28", False, False, None, 150, ""))
    assert ok["web_cents"] == 15000 and ok["regular_cents"] is None and ok["weight"] == "MODERATE"
    assert mw.listing({**raw("S", "1 S St", "92026", "LOW", "2026-11-28", False, False, 200, 150, ""), "store_name": ""}) is None
