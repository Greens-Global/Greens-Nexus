"""A competitor's special read from its words (ops_specials.py), against the
real lines StorTrack carried for our competitors in 11/2026, and the price
after the special.

Pure functions, no database. Run alone: python -m pytest test_ops_specials.py
"""
import pytest

import ops_specials as sp


def part(pct=None, months=None, start=1, amount=None, condition="", fixed=None):
    return {"pct": pct, "amountCents": amount, "fixedCents": fixed, "months": months, "start": start,
            "condition": condition}


# (the line as the feed gave it, the choices it should read as, clear?)
REAL = [
    ("50% Off Three Months", [[part(50.0, 3)]], True),
    ("50% off Two Months", [[part(50.0, 2)]], True),
    ("50% OFF TWO MONTHS", [[part(50.0, 2)]], True),
    ("50% Off 4 Months", [[part(50.0, 4)]], True),
    ("50% Off One Month", [[part(50.0, 1)]], True),
    ("50% OFF 2 FULL Months", [[part(50.0, 2)]], True),
    ("2 FULL MONTHS 1/2 OFF", [[part(50.0, 2)]], True),
    ("4 mos, 1/2 Off", [[part(50.0, 4)]], True),
    ("70% off 3 months' rent", [[part(70.0, 3)]], True),
    ("50% off 6 months' rent", [[part(50.0, 6)]], True),
    ("25% Off for 3 Months", [[part(25.0, 3)]], True),
    ("75% Off For 3 Months", [[part(75.0, 3)]], True),
    ("50% OFF FIRST MONTH'S RENT", [[part(50.0, 1)]], True),
    ("FREE First Month!", [[part(100.0, 1)]], True),
    ("First Month FREE", [[part(100.0, 1)]], True),
    ("1st Full Month Free!", [[part(100.0, 1)]], True),
    ("1st Month Rent Free *", [[part(100.0, 1)]], True),
    ("50% Off 2 Months w/ ACH Autopay", [[part(50.0, 2, condition="autopay")]], True),
    ("25% Off 1st Month w/ ACH Autopay", [[part(25.0, 1, condition="autopay")]], True),
    ("$243-50% Off First Two Months", [[part(50.0, 2)]], True),
    ("50% OFF 3 FIRST Months - Promo Rate : 49", [[part(50.0, 3)]], True),
    ("50% OFF 2 FULL Months - Promo Rate : 126", [[part(50.0, 2)]], True),
    ("50% off 1st month w/ ACH Autopay", [[part(50.0, 1, condition="autopay")]], True),
    ("$1 First Month!", [[part(months=1, fixed=100)]], True),
    ("$0 FIRST MONTH'S RENT", [[part(months=1, fixed=0)]], True),
    ("40% Off & First Month Free", [[part(40.0), part(100.0, 1)]], False),
    ("25% OFF & Half Off First Month", [[part(25.0), part(50.0, 1)]], False),
    ("40% Off & Second Month Free", [[part(40.0), part(100.0, 1, start=2)]], False),
    ("35% Off & Half Off First Month", [[part(35.0), part(50.0, 1)]], False),
    ("1st Month Rent Free * | 51% Savings!", [[part(100.0, 1)], [part(51.0)]], False),
    ("$99.5-50% off first two months", [[part(50.0, 2)]], True),
    # A part with no length is kept but the special is not clear.
    ("50% Off", [[part(50.0)]], False),
    ("25% OFF", [[part(25.0)]], False),
    ("40% Off", [[part(40.0)]], False),
    ("50% Savings!", [[part(50.0)]], False),
    ("$15 Off", [[part(amount=1500)]], False),
    ("First Month Free & 40% Off", [[part(100.0, 1), part(40.0)]], False),
    ("Second Month Free & 40% Off", [[part(100.0, 1, start=2), part(40.0)]], False),
    ("Half Off First Month & 25% OFF", [[part(50.0, 1), part(25.0)]], False),
    # "|" is a choice between specials.
    ("4 mos, 1/2 Off | 2nd Full Month Free", [[part(50.0, 4)], [part(100.0, 1, start=2)]], True),
    ("1st Month Rent Free * | 50% Savings!", [[part(100.0, 1)], [part(50.0)]], False),
    # Nothing to read.
    ("Flash Sale", [], False),
    ("2 Discounts Available", [], False),
    ("", [], False),
]


@pytest.mark.parametrize("text, alternatives, clear", REAL, ids=[r[0] or "(empty)" for r in REAL])
def test_real_lines(text, alternatives, clear):
    got = sp.parse(text)
    assert got["alternatives"] == alternatives
    assert got["clear"] is clear
    assert got["parsed"] is bool(alternatives)
    assert got["text"] == text


def test_none_and_spacing():
    assert sp.parse(None) == {"text": "", "alternatives": [], "parsed": False, "unread": 0, "clear": False}
    assert sp.parse("  50%   Off   Three  Months ")["alternatives"] == [[part(50.0, 3)]]


def test_a_choice_that_cannot_be_read_makes_the_special_unclear():
    got = sp.parse("50% Off 2 Months | Ask in store")
    assert got["alternatives"] == [[part(50.0, 2)]] and got["clear"] is False and got["unread"] == 1
    assert sp.net_effective(15000, got)["clear"] is False


def test_numbers_that_are_not_a_length_or_a_percent():
    assert sp.parse("0% Off 3 Months")["alternatives"] == []          # not a discount
    assert sp.parse("150% Off 3 Months")["alternatives"] == []        # not a real percent
    assert sp.parse("50% Off 36 Months")["alternatives"] == [[part(50.0)]]   # a length we do not believe


def test_describe():
    assert sp.describe(part(50.0, 3)) == "50% off for 3 months"
    assert sp.describe(part(50.0, 1)) == "50% off for 1 month"
    assert sp.describe(part(100.0, 1)) == "First month free"
    assert sp.describe(part(100.0, 1, start=2)) == "Month 2 free"
    assert sp.describe(part(40.0)) == "40% off, length not stated"
    assert sp.describe(part(amount=1500)) == "$15.00 off, length not stated"
    assert sp.describe(part(50.0, 2, condition="autopay")) == "50% off for 2 months with autopay"
    assert sp.describe(part(25.0, 3, start=2)) == "25% off for 3 months from month 2"


def test_price_after_the_special():
    # $150 at 50% off three months, over 12 months: (3 x $75 + 9 x $150) / 12 = $131.25.
    r = sp.net_effective(15000, sp.parse("50% Off Three Months"))
    assert r == {"cents": 13125, "savedCents": 22500, "clear": True,
                 "applied": ["50% off for 3 months"], "inWebPrice": [], "notApplied": []}
    # First month free: 11 x $150 / 12 = $137.50.
    assert sp.net_effective(15000, sp.parse("First Month FREE"))["cents"] == 13750
    # A shorter stay makes the same special worth more.
    assert sp.net_effective(15000, sp.parse("50% Off Three Months"), 6)["cents"] == 11250
    # A special longer than the stay only counts for the stay.
    assert sp.net_effective(15000, sp.parse("50% off 6 months' rent"), 3)["cents"] == 7500


def test_a_part_with_no_length_is_shown_but_never_applied():
    r = sp.net_effective(15000, sp.parse("First Month Free & 40% Off"))
    assert r["cents"] == 13750 and r["clear"] is False
    assert r["applied"] == ["First month free"] and r["notApplied"] == ["40% off, length not stated"]
    only = sp.net_effective(15000, sp.parse("50% Savings!"))
    assert only["cents"] == 15000 and only["savedCents"] == 0 and only["clear"] is False
    assert only["applied"] == [] and only["notApplied"] == ["50% off, length not stated"]


def test_a_part_with_no_length_is_confirmed_from_the_two_prices():
    """The feed of 11/2026: "50% Off" listings carry a web price half the
    in-store price; "First Month Free & 40% Off" a web price 60% of it."""
    half = sp.net_effective(7500, sp.parse("50% Off"), regular_cents=15000)
    assert half["cents"] == 7500 and half["clear"] is True
    assert half["inWebPrice"] == ["50% off, length not stated"] and half["notApplied"] == []
    both = sp.net_effective(9000, sp.parse("First Month Free & 40% Off"), regular_cents=15000)
    assert both["clear"] is True and both["applied"] == ["First month free"]
    assert both["cents"] == 8250 and both["inWebPrice"] == ["40% off, length not stated"]     # 11 x $90 / 12
    # The web price does not show the 40%: not confirmed, not applied, not clear.
    loose = sp.net_effective(15000, sp.parse("First Month Free & 40% Off"), regular_cents=15000)
    assert loose["clear"] is False and loose["notApplied"] == ["40% off, length not stated"]
    assert loose["inWebPrice"] == [] and loose["cents"] == 13750
    dollars = sp.net_effective(13500, sp.parse("$15 Off"), regular_cents=15000)
    assert dollars["clear"] is True and dollars["inWebPrice"] == ["$15.00 off, length not stated"]
    # A timed special is never "in the web price", whatever the prices say.
    timed = sp.parse("50% Off Three Months")["alternatives"][0][0]
    assert sp.in_web_price(timed, 7500, 15000) is None
    assert sp.in_web_price(part(50.0), 7500, None) is None
    assert sp.in_web_price(part(50.0), 7800, 15000) is True        # 52%: inside the 2 points
    assert sp.in_web_price(part(50.0), 8000, 15000) is False       # 53.3%: outside


def test_the_customer_takes_the_better_choice():
    # 4 months half off saves $300; month 2 free saves $150.
    r = sp.net_effective(15000, sp.parse("4 mos, 1/2 Off | 2nd Full Month Free"))
    assert r["savedCents"] == 30000 and r["cents"] == 12500 and r["applied"] == ["50% off for 4 months"]


def test_parts_that_overlap_are_not_stacked():
    special = {"alternatives": [[part(50.0, 1), part(25.0, 3)]], "clear": True}
    # Month 1 at 50% (the bigger), months 2 and 3 at 25%: 75 + 112.50 + 112.50 + 9 x 150.
    assert sp.net_effective(15000, special)["cents"] == int((7500 + 11250 + 11250 + 9 * 15000) / 12 + 0.5)


def test_a_dollar_amount_off_with_a_length():
    special = {"alternatives": [[part(amount=2500, months=3)]], "clear": True}
    assert sp.net_effective(15000, special)["savedCents"] == 7500
    assert sp.net_effective(2000, special)["savedCents"] == 6000       # never below $0


def test_a_set_price_for_the_first_month():
    one = sp.parse("$1 First Month!")
    assert sp.describe(one["alternatives"][0][0]) == "$1.00 for the first month"
    # $1 then 11 x $150: (100 + 165000) / 12 = $137.58.
    assert sp.net_effective(15000, one)["cents"] == 13758
    zero = sp.net_effective(15000, sp.parse("$0 FIRST MONTH'S RENT"))
    assert zero["cents"] == 13750 and zero["applied"] == ["$0.00 for the first month"]
    # A set price above the rent never raises it.
    assert sp.net_effective(50, one)["cents"] == 50


def test_no_price_no_special():
    assert sp.net_effective(None, sp.parse("50% Off Three Months"))["cents"] is None
    assert sp.net_effective(0, sp.parse("50% Off Three Months"))["cents"] is None
    plain = sp.net_effective(15000, None)
    assert plain["cents"] == 15000 and plain["clear"] is False
    assert sp.net_effective(15000, sp.parse("Flash Sale"))["cents"] == 15000
