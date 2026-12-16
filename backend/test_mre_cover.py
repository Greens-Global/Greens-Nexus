"""MRE covered periods (Neil, 12/02/2026).

"It should highlight the whole year that applies to that payment so it doesn't
look like payments are getting missed. It should show what period it covers.
For example if a payment is made in May it would expire the following year and
so it would create a band correctly. Let's get it right."

A line that is not monthly is covered for its own length from the month a
payment posts. The cases are production's own shapes (12/02/2026): a bill paid
each August with Start set to August, a renewal paid a month early, a bill
booked a twelfth a month, a quarterly bill whose cadence slipped.

Run on its own: python -m pytest test_mre_cover.py
"""
import _testdb  # noqa: F401 - a throwaway database before `database` is imported

import asyncio
import unittest
from datetime import date

import recurring_stale
from routers import accounting_mre as mre

TODAY = date(2026, 12, 2)
PAIR = ("47000", "V1")


def line(**over):
    base = {"id": "L1", "entityCode": "47000", "entityName": "E", "vendorId": "V1", "vendorName": "Vendor", "expenseAccounts": ["68000"],
            "category": "other", "frequency": "annual", "frequencyMonths": 0, "variancePct": 0, "expectedAmount": 1200.0,
            "startDate": "2026-01-01", "endDate": "", "status": "active", "notes": "", "amountChanges": []}
    return {**base, **over}


def posted(months):
    """{pair: {'YYYY-MM': {gl: amount}}} from {'YYYY-MM': amount}."""
    return {PAIR: {k: {"68000": v} for k, v in months.items()}}


def row(l, months, year=2026, today=TODAY):
    return mre.grid([l], posted(months), year, today)["rows"][0]


def marks(r):
    ch = {"paid": "P", "covered": "#", "short": "s", "over": "O", "missed": "M", "upcoming": "u", "none": "."}
    return "".join(ch[c["status"]] for c in r["months"])


class ThePeriodAPaymentCovers(unittest.TestCase):
    def test_paid_in_may_covers_to_the_following_april(self):
        r = row(line(), {"2026-05": 1200.0})
        self.assertEqual(marks(r), "....P#######")
        self.assertEqual(r["cover"], {"from": "2026-05", "to": "2027-04", "ended": False})
        self.assertEqual(r["months"][4]["cover"], {"from": "2026-05", "to": "2027-04", "paidIn": "2026-05", "paid": 1200.0})
        self.assertEqual(r["months"][8]["cover"], r["months"][4]["cover"])        # a covered month names the payment
        self.assertEqual((r["monthsMissed"], r["balance"]), (0, 0.0))
        # The year after: January to April are still covered, and the next one is due in May.
        nxt = row(line(), {"2026-05": 1200.0}, year=2027, today=date(2027, 3, 10))
        self.assertEqual(marks(nxt), "####u.......")
        self.assertEqual((nxt["months"][4]["expected"], nxt["months"][4]["due"]), (1200.0, True))

    def test_last_years_payment_covers_this_years_first_months(self):
        # Start is the month the bill falls due (how people fill it in): the
        # payment before it still covers January to June.
        r = row(line(startDate="2026-08-01", expectedAmount=250.0), {"2025-07": 250.0, "2026-08": 250.0})
        self.assertEqual(marks(r), "######.P####")
        self.assertEqual(r["months"][0]["cover"], {"from": "2025-07", "to": "2026-06", "paidIn": "2025-07", "paid": 250.0})
        self.assertEqual(r["cover"], {"from": "2026-08", "to": "2027-07", "ended": False})

    def test_a_renewal_paid_early_starts_where_the_cover_ends(self):
        r = row(line(expectedAmount=2805.0, variancePct=5), {"2025-09": 2775.0, "2026-08": 2805.0})
        self.assertEqual(marks(r), "#######P####")
        self.assertEqual(r["cover"], {"from": "2026-09", "to": "2027-08", "ended": False})
        self.assertEqual(r["months"][7]["cover"]["from"], "2026-09")              # August's payment is September's renewal
        # A second payment early in the period is an extra, never a renewal.
        terms = mre.cover_terms(line(), {"2026-01": 1200.0, "2026-03": 1200.0})
        self.assertEqual([(t["from"], t["to"], t["paid"]) for t in terms], [("2026-01", "2026-12", 2400.0)])

    def test_the_amount_is_expected_the_month_after_the_cover_ends(self):
        r = row(line(expectedAmount=30.0), {"2025-06": 75.0})
        self.assertEqual(marks(r), "#####u......")                              # June, still Upcoming until the year is over (Charmi, 10/27)
        self.assertEqual(r["months"][5]["expected"], 30.0)
        self.assertEqual(r["cover"], {"from": "2025-06", "to": "2026-05", "ended": True})
        self.assertEqual(marks(row(line(expectedAmount=30.0), {"2025-06": 75.0}, today=date(2027, 1, 5))), "#####M......")
        # Paid in December: this December is the next one.
        self.assertEqual(marks(row(line(expectedAmount=7500.0), {"2025-12": 7500.0})), "###########u")

    def test_a_small_posting_starts_nothing(self):
        self.assertEqual(mre.cover_terms(line(), {"2026-03": 599.99}), [])
        self.assertEqual(len(mre.cover_terms(line(), {"2026-03": 600.0})), 1)
        self.assertNotIn("cover", row(line(), {"2026-03": 100.0}))

    def test_a_bill_booked_a_twelfth_a_month_shows_no_cover_caption(self):
        months = {"2025-03": 800.0, **{f"2026-{m:02d}": 66.67 for m in range(1, 13)}}
        r = row(line(expectedAmount=800.0, variancePct=5), months)
        self.assertEqual(marks(r), "PPPPPPPPPPPP")
        self.assertNotIn("cover", r)

    def test_monthly_lines_are_untouched(self):
        r = row(line(frequency="monthly", expectedAmount=100.0), {"2025-12": 100.0, "2026-01": 100.0, "2026-03": 100.0})
        self.assertEqual(marks(r)[:3], "PMP")
        self.assertNotIn("cover", r)
        self.assertFalse(any("cover" in c for c in r["months"]))

    def test_an_ended_line_is_not_covered_past_its_end(self):
        r = row(line(endDate="2026-08-31"), {"2026-05": 1200.0})
        self.assertEqual(marks(r), "....P###....")

    def test_a_ledger_that_could_not_be_read_is_as_before(self):
        r = mre.grid([line()], {}, 2026, TODAY, {PAIR})["rows"][0]
        self.assertEqual(r["months"][0]["status"], "unknown")
        self.assertNotIn("cover", r)


class QuarterlyAndSemiAnnual(unittest.TestCase):
    def test_quarterly_reads_as_one_unbroken_row(self):
        months = {"2025-10": 77.43, "2026-01": 77.43, "2026-04": 77.43, "2026-07": 85.32, "2026-10": 85.35}
        r = row(line(frequency="quarterly", expectedAmount=85.35, variancePct=10), months)
        self.assertEqual(marks(r), "P##P##P##P##")
        self.assertEqual(r["cover"], {"from": "2026-10", "to": "2026-12", "ended": False})

    def test_semi_annual_whose_second_half_is_due(self):
        r = row(line(frequency="semi_annual", expectedAmount=20156.28), {"2025-12": 20156.28, "2026-04": 20156.28})
        # December's payment covers Dec - May; April's is the renewal paid early (Jun - Nov); December is next.
        self.assertEqual(marks(r), "###P#######u")
        self.assertEqual(r["cover"], {"from": "2026-06", "to": "2026-11", "ended": True})


class EveryNMonths(unittest.TestCase):
    L = dict(frequency="custom", frequencyMonths=3, expectedAmount=68.40, variancePct=10, startDate="2026-02-02")

    def test_judged_by_its_covered_periods(self):
        months = {"2025-10": 73.59, "2026-02": 73.59, "2026-05": 73.59, "2026-07": 80.25, "2026-10": 80.25}
        r = row(line(**self.L), months)
        self.assertEqual(marks(r), ".P##P#O##O##")
        self.assertEqual(r["cover"], {"from": "2026-11", "to": "2027-01", "ended": False})
        self.assertEqual([c["expected"] for c in r["months"]], [0, 68.4, 0, 0, 68.4, 0, 68.4, 0, 0, 68.4, 0, 0])
        self.assertEqual(r["monthsMissed"], 0)

    def test_after_the_cover_it_falls_due_every_n_months(self):
        r = row(line(**self.L), {"2026-02": 68.40})
        self.assertEqual(marks(r), ".P##M..M..M.")                              # May, August, November - each over, nothing posted
        self.assertEqual(r["monthsMissed"], 3)
        self.assertEqual(r["cover"], {"from": "2026-02", "to": "2026-04", "ended": True})
        # Less than half the amount on the month it is due: Short, and no new period.
        self.assertEqual(marks(row(line(**self.L), {"2026-02": 68.40, "2026-05": 20.0}))[:8], ".P##s..M")

    def test_a_bill_skipped_between_two_covered_periods_reads_missed(self):
        # Every 4 months: paid May 2025 (May - Aug) and May 2026 (May - Aug); the
        # September and January bills in between were never paid.
        L = dict(frequency="custom", frequencyMonths=4, expectedAmount=100.0, startDate="2025-01-01")
        r = row(line(**L), {"2025-05": 100.0, "2026-05": 100.0})
        self.assertEqual(marks(r), "M...P###M...")                              # January skipped, May paid, September missed
        self.assertEqual(r["monthsMissed"], 2)
        r25 = row(line(**L), {"2025-05": 100.0, "2026-05": 100.0}, year=2025)
        self.assertEqual(marks(r25)[4:], "P###M...")                            # September 2025 skipped

    def test_a_bill_paid_a_little_late_is_not_counted_twice(self):
        # Every 4 months: paid May (May - Aug), the next one paid in October,
        # two months late - September is not Missed as well.
        L = dict(frequency="custom", frequencyMonths=4, expectedAmount=100.0, startDate="2026-01-01")
        r = row(line(**L), {"2026-05": 100.0, "2026-10": 100.0})
        self.assertEqual(marks(r)[4:], "P###.P##")

    def test_an_extra_inside_a_period_reads_with_it_and_counts(self):
        r = row(line(**self.L), {"2026-02": 68.40, "2026-03": 20.0})
        self.assertEqual(marks(r)[:4], ".OO#")
        self.assertEqual((r["expectedToDate"], r["paidToDate"]), (68.4 * 4, 88.4))   # Feb, then May / Aug / Nov with nothing

    def test_nothing_ever_posted_keeps_the_due_months_from_the_start(self):
        r = row(line(**{**self.L, "startDate": "2026-01-01"}), {})
        self.assertEqual(marks(r), "M..M..M..M..")


class WhatIsReadBeforeJanuary(unittest.TestCase):
    def test_two_of_the_lines_own_lengths_capped(self):
        self.assertEqual(mre.cover_back(line()), 24)
        self.assertEqual(mre.cover_back(line(frequency="quarterly")), 6)
        self.assertEqual(mre.cover_back(line(frequency="custom", frequencyMonths=48)), mre.COVER_BACK_MAX)
        self.assertEqual(mre.cover_back(line(frequency="monthly")), 0)

    def test_the_reads_are_three_years_at_most(self):
        self.assertEqual(mre.cover_spans(2026, 6), [("2025-07-01", "2025-12-31")])
        self.assertEqual(mre.cover_spans(2026, 24), [("2024-01-01", "2025-12-31")])
        self.assertEqual(mre.cover_spans(2026, 60), [("2023-01-01", "2025-12-31"), ("2021-01-01", "2022-12-31")])
        self.assertEqual(mre.cover_spans(2026, 0), [])


class NeverPossiblyEndedWhileCovered(unittest.TestCase):
    def test_covered_now(self):
        every_two_years = line(frequency="custom", frequencyMonths=24, expectedAmount=500.0)
        # Paid 01/2023 (to 12/2024), renewed eight months early in 05/2024: covered 01/2025 to 12/2026.
        paid = {"2023-01": 500.0, "2024-05": 500.0}
        self.assertTrue(mre.covered_now(every_two_years, paid, date(2026, 12, 2)))
        self.assertFalse(mre.covered_now(every_two_years, paid, date(2027, 1, 2)))
        self.assertFalse(mre.covered_now(line(frequency="monthly"), {"2026-12": 1200.0}, date(2026, 12, 2)))

    def test_the_check_asks_only_for_a_quiet_line_and_survives_a_failed_read(self):
        every_two_years = line(frequency="custom", frequencyMonths=24, expectedAmount=500.0)
        seen = []

        async def earlier(scope, lines, year):
            seen.append((lines[0]["id"], year))
            return {PAIR: {"2023-01": {"68000": 500.0}, "2024-05": {"68000": 500.0}}}

        async def broken(scope, lines, year):
            raise RuntimeError("accounting is down")
        keep = mre._cover_payments
        try:
            mre._cover_payments = earlier
            self.assertTrue(asyncio.run(recurring_stale._mre_covered(every_two_years, {}, date(2026, 12, 2))))
            self.assertEqual(seen, [("L1", 2026)])
            mre._cover_payments = broken
            self.assertFalse(asyncio.run(recurring_stale._mre_covered(every_two_years, {}, date(2026, 12, 2))))
        finally:
            mre._cover_payments = keep


if __name__ == "__main__":
    unittest.main()
