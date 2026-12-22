"""GET /markets parsers (Neil, 12/21/2026). No network: the readers are fed
the sources' own shapes, copied 12/21/2026."""
import asyncio
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

from routers import markets as m

CURVE = """Date,"1 Mo","2 Yr","5 Yr","10 Yr","30 Yr"
12/19/2026,4.2,4.81,4.82,4.98,5.37
12/21/2026,4.2,4.86,4.86,5.02,5.41
"""
PMMS = """date,pmms30,pmms30p,pmms15
4/2/1971,7.33, ,
"12/10/2026","7.23","","6.51"
"12/17/2026","7.15","","6.55"
"""


class Parsers(unittest.TestCase):
    def test_curve_newest_and_previous_day(self):
        got = m.parse_curve(CURVE)
        self.assertEqual(got["t10"], {"pct": 5.02, "asOf": "2026-12-21", "prev": 4.98})
        self.assertEqual(got["t2"]["pct"], 4.86)
        self.assertEqual(got["t5"]["prev"], 4.82)

    def test_mortgage_newest_week(self):
        self.assertEqual(m.parse_pmms(PMMS), {"pct": 7.15, "asOf": "2026-12-17", "prev": 7.23})
        self.assertIsNone(m.parse_pmms("date,pmms30\n"))

    def test_sofr_with_average(self):
        two = {"refRates": [{"effectiveDate": "2026-12-17", "percentRate": 4.17}, {"effectiveDate": "2026-12-18", "percentRate": 4.18}]}
        avg = {"refRates": [{"effectiveDate": "2026-12-21", "average30day": 4.03099}]}
        self.assertEqual(m.parse_sofr(two, avg), {"pct": 4.18, "asOf": "2026-12-18", "prev": 4.17, "avg30": 4.031})
        self.assertNotIn("avg30", m.parse_sofr(two, None))

    def test_fed_funds_and_prime(self):
        got = m.parse_effr({"refRates": [{"effectiveDate": "2026-12-18", "percentRate": 4.14, "targetRateFrom": 4.0, "targetRateTo": 4.25}]})
        self.assertEqual(got["fedFunds"]["high"], 4.25)
        self.assertEqual(got["prime"], {"pct": 7.25, "asOf": "2026-12-18"})

    def test_market_hours_are_new_york_weekdays(self):
        ny = ZoneInfo("America/New_York")
        self.assertTrue(m.market_open(datetime(2026, 12, 21, 10, 0, tzinfo=ny)))
        self.assertFalse(m.market_open(datetime(2026, 12, 21, 16, 0, tzinfo=ny)))
        self.assertFalse(m.market_open(datetime(2026, 12, 19, 11, 0, tzinfo=ny)))  # Saturday

    def test_unbelievable_numbers_never_get_through(self):
        for bad in ("NaN", "inf", "-12", "400", "", None, "abc"):
            with self.assertRaises((ValueError, TypeError)):
                m.rate(bad)
        self.assertEqual(m.rate("4.18"), 4.18)
        self.assertNotIn("t10", m.parse_curve('Date,"10 Yr"\n12/21/2026,NaN\n'))
        bad_effr = {"refRates": [{"effectiveDate": "2026-12-18", "percentRate": 4.14, "targetRateFrom": 4.25, "targetRateTo": 4.0}]}
        with self.assertRaises(ValueError):
            m.parse_effr(bad_effr)

    def test_an_error_answer_from_the_index_source_is_no_quote(self):
        self.assertIsNone(m.parse_quote("^GSPC", "S&P 500", {"Error Message": "Invalid API KEY."}))
        self.assertIsNone(m.parse_quote("^GSPC", "S&P 500", []))
        q = m.parse_quote("^GSPC", "S&P 500", [{"price": 7348.56, "changesPercentage": "0.64", "timestamp": 1797889439}])
        self.assertEqual((q["price"], q["changePct"], q["at"]), (7348.56, 0.64, 1797889439))


def _src(name, keys, fn):
    return (name, keys, fn)


class Keeping(unittest.TestCase):
    """A source that fails keeps its last good value; one that keeps failing waits before it is asked again."""

    def test_last_good_value_is_kept_and_named_missing_only_after_a_day(self):
        k = m._Keeper()
        calls = {"n": 0}
        def ok():
            calls["n"] += 1
            return {"t10": {"pct": 5.02}}
        def down():
            calls["n"] += 1
            raise OSError("down")
        m._read_sources([_src("Treasury", ("t10",), ok)], k, 1000.0)
        m._read_sources([_src("Treasury", ("t10",), down)], k, 3000.0)
        rates, missing, stale = m._view(k, [_src("Treasury", ("t10",), ok)], 6000.0)
        self.assertEqual(rates["t10"]["pct"], 5.02)
        self.assertEqual(missing, [])
        self.assertTrue(stale)
        # failed at 3000: not asked again until RETRY_AFTER has passed
        n = calls["n"]
        m._read_sources([_src("Treasury", ("t10",), down)], k, 3000.0 + m.RETRY_AFTER - 1)
        self.assertEqual(calls["n"], n)
        rates, missing, _ = m._view(k, [_src("Treasury", ("t10",), ok)], 1000.0 + m.STALE_OK + 1)
        self.assertEqual((rates, missing), ({}, ["Treasury"]))

    def test_one_source_down_never_takes_the_others(self):
        k = m._Keeper()
        def down():
            raise OSError("down")
        srcs = [_src("SOFR", ("sofr",), lambda: {"sofr": {"pct": 4.18}}), _src("Mortgage", ("mortgage30",), down),
                _src("Empty", ("x",), lambda: {"x": None})]
        m._read_sources(srcs, k, 10.0)
        rates, missing, _ = m._view(k, srcs, 11.0)
        self.assertEqual(rates, {"sofr": {"pct": 4.18}})
        self.assertEqual(missing, ["Mortgage", "Empty"])


class Route(unittest.TestCase):
    def test_the_route_answers_even_when_everything_is_down(self):
        real_rates, real_spread = m.current_rates, m._read_spread
        async def boom():
            raise RuntimeError("x")
        def boom_db():
            raise RuntimeError("db")
        m.current_rates, m._read_spread = boom, boom_db
        try:
            out = asyncio.run(m.markets(user={"email": "a@b.c"}))
        finally:
            m.current_rates, m._read_spread = real_rates, real_spread
        self.assertEqual(out["rates"], {})
        self.assertEqual(out["refiSpreadPct"], 2.0)
        self.assertFalse(out["markets"]["enabled"])


class Spread(unittest.TestCase):
    def test_default_and_bad_value_read_as_two_percent(self):
        class Row:
            value = ""
        class Db:
            def __init__(self, row): self.row = row
            def get(self, model, key): return self.row
        self.assertEqual(m.refi_spread(Db(None)), 2.0)
        self.assertEqual(m.refi_spread(Db(Row())), 2.0)
        r = Row(); r.value = "1.75"
        self.assertEqual(m.refi_spread(Db(r)), 1.75)
        r.value = "x"
        self.assertEqual(m.refi_spread(Db(r)), 2.0)


if __name__ == "__main__":
    unittest.main()
