"""The rate plans (ops_rate_plans.py): every threshold of the six plans Miranda
keeps in Egnyte ("Rate Plans.xlsx" and the six Edit Rate Plan screens), the
half-dollar rounding and the cases where a plan gives no rate.

Pure functions, no database. Run alone: python -m pytest test_ops_rate_plans.py
"""
import pytest

import ops_rate_plans as rp

# The source, typed from the screens of 07/22/2026: plan -> (occupancy at or
# above, change). A plan edited in the module must fail here first.
SOURCE = {
    "storage": [(97, 10), (94, 5), (90, 2), (70, 0), (40, -5), (0, -10)],
    "storage_economy": [(86, 0), (85, -5), (70, -10), (40, -15), (0, -20)],
    "storage_premium": [(90, 15), (0, 10)],
    "parking": [(90, 10), (70, 0), (40, -10), (0, -20)],
    "parking_economy": [(86, 0), (85, -5), (70, -10), (40, -15), (0, -20)],
    "parking_premium": [(90, 15), (0, 10)],
}
NAMES = {
    "storage": "Default - Self-Storage", "storage_economy": "Default - Self Storage - Economy",
    "storage_premium": "Default - Self Storage - Premium", "parking": "Default - Parking",
    "parking_economy": "Default - Parking - Economy", "parking_premium": "Default - Parking - Premium",
}


def test_the_plans_are_the_source_line_for_line():
    assert set(rp.PLANS) == set(SOURCE)
    for key, steps in SOURCE.items():
        assert list(rp.PLANS[key]["steps"]) == steps, key
        assert rp.PLANS[key]["name"] == NAMES[key]


def test_every_plan_is_ordered_and_ends_at_zero():
    for key, plan in rp.PLANS.items():
        thresholds = [t for t, _ in plan["steps"]]
        assert thresholds == sorted(thresholds, reverse=True), key
        assert thresholds[-1] == 0, key


@pytest.mark.parametrize("key", sorted(SOURCE))
def test_each_threshold_and_the_unit_below_it(key):
    """On 1,000 units: exactly at a threshold takes that step; one unit under
    it takes the next step down."""
    steps = SOURCE[key]
    for i, (threshold, pct) in enumerate(steps):
        assert rp.step_for(key, threshold * 10, 1000) == (threshold, pct)
        if threshold:
            assert rp.step_for(key, threshold * 10 - 1, 1000) == steps[i + 1]


def test_a_fraction_under_a_threshold_does_not_reach_it():
    # 32 of 33 is 96.97%: under 97, so +5 (the 94 step), not +10.
    assert rp.step_for("storage", 32, 33) == (94, 5)
    assert rp.step_for("storage", 97, 100) == (97, 10)
    # The Economy plan's one-point step: 85% is -5, 86% is the standard rate, 84.9% is -10.
    assert rp.step_for("storage_economy", 85, 100) == (85, -5)
    assert rp.step_for("storage_economy", 86, 100) == (86, 0)
    assert rp.step_for("storage_economy", 849, 1000) == (70, -10)


@pytest.mark.parametrize("standard, pct, expected", [
    (10000, 0, 10000),
    (10000, 10, 11000),
    (16800, 10, 18500),      # $184.80 -> $185.00
    (16800, 5, 17650),       # $176.40 -> $176.50
    (16800, 2, 17150),       # $171.36 -> $171.50
    (16800, -5, 15950),      # $159.60 -> $159.50
    (16800, -10, 15100),     # $151.20 -> $151.00
    (9450, -20, 7550),       # $75.60 -> $75.50
    (10250, 10, 11300),      # $112.75 is a tie -> up to $113.00
    (10250, -10, 9250),      # $92.25 is a tie -> up to $92.50
    (5800, 15, 6650),        # $66.70 -> $66.50
])
def test_half_dollar_rounding(standard, pct, expected):
    assert rp.half_dollar(standard, pct) == expected
    assert rp.half_dollar(standard, pct) % 50 == 0


def test_web_rate_reads_like_the_screen():
    r = rp.web_rate("storage", 16800, 200, 202)          # 99% full
    assert r["applies"] and r["webCents"] == 18500 and r["pct"] == 10 and r["threshold"] == 97
    assert r["occupancyPct"] == 99.0
    assert r["reason"] == ("Default - Self-Storage: 200 of 202 rented (99%) is at or above 97%, "
                           "so the web rate is the standard rate plus 10%.")
    hold = rp.web_rate("storage", 13100, 171, 203)        # 84.2%
    assert hold["webCents"] == 13100 and hold["pct"] == 0
    assert "stays at the standard rate" in hold["reason"]
    low = rp.web_rate("parking", 9450, 30, 100)
    assert low["webCents"] == 7550 and low["pct"] == -20 and "minus 20%" in low["reason"]


def test_a_plan_gives_no_rate_when_it_should_not():
    small = rp.web_rate("storage", 16800, 5, 5)
    assert not small["applies"] and small["webCents"] is None
    assert "more than 5 units" in small["reason"] and "this one has 5" in small["reason"]
    assert rp.web_rate("storage", 16800, 6, 6)["applies"]
    assert rp.web_rate("storage_premium", 16800, 2, 2)["webCents"] == 19300      # Premium has no unit floor
    for standard in (None, 0, -100):
        r = rp.web_rate("storage", standard, 50, 100)
        assert not r["applies"] and "No standard rate" in r["reason"]
    assert "nothing to price" in rp.web_rate("storage", 16800, 0, 0)["reason"]
    assert "do not add up" in rp.web_rate("storage", 16800, 11, 10)["reason"]
    assert "do not add up" in rp.web_rate("storage", 16800, -1, 10)["reason"]
    unknown = rp.web_rate("nope", 16800, 5, 10)
    assert not unknown["applies"] and "No rate plan" in unknown["reason"]


def test_default_plan_tells_storage_from_parking():
    assert rp.default_plan(False) == "storage"
    assert rp.default_plan(True) == "parking"
