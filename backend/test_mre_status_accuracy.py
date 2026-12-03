"""Accounting -> MRE status accuracy (12/01/2026, Neil: "give it a full pass") - as tests.

Three things the 2026 production pass found wrong with how a month reads, each
the sheet's doing and not the vendor's:

  - a bill that posted late (or two in one month) read Missed and Over - a
    catch-up payment now settles the open month (Covered), as on MRI;
  - two lines of the same vendor and entity sharing an expense account each
    counted the vendor's whole posting - each now gets its own part;
  - a price that moved left a line Short or Over every month - the row now
    carries the amount it has been posting (drift) for a person to accept.

Only the arithmetic (accounting_mre.grid and its helpers); no ledger, no
database rows.

    python -m pytest test_mre_status_accuracy.py -q
"""
import os
import unittest
from datetime import date

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from routers import accounting_mre as mre

PAIR = ("E1", "V1")
DEC = date(2026, 12, 15)


def line(**kw) -> dict:
    return {"id": kw.pop("id", "L1"), "entityCode": "E1", "vendorId": "V1", "expenseAccounts": ["6000"], "expectedAmount": 100.0,
            "frequency": "monthly", "frequencyMonths": 0, "variancePct": 0, "startDate": "2026-01-01", "endDate": "", "status": "active",
            "amountChanges": [], **kw}


def posted(amounts: dict, gl: str = "6000") -> dict:
    """{month number: amount} as the grid's payments for the one pair."""
    return {PAIR: {f"2026-{m:02d}": {gl: v} for m, v in amounts.items()}}


def statuses(row: dict) -> list[str]:
    return [c["status"] for c in row["months"]]


class CatchUpPayments(unittest.TestCase):
    def test_a_late_payment_settles_the_month_it_was_for(self):
        out = mre.grid([line()], posted({1: 100, 3: 200, 4: 100}), 2026, date(2026, 5, 10))
        row = out["rows"][0]
        self.assertEqual(statuses(row)[:4], ["paid", "covered", "paid", "paid"])
        feb, mar = row["months"][1], row["months"][2]
        self.assertEqual((feb["covered"], feb["coveredBy"]), (100.0, ["2026-03"]))
        self.assertEqual((mar["applied"], mar["appliedTo"]), (100.0, ["2026-02"]))
        self.assertEqual(row["monthsMissed"], 0)
        self.assertEqual(out["summary"]["missed"], 0)

    def test_the_money_is_the_same_either_way(self):
        row = mre.grid([line()], posted({1: 100, 3: 200, 4: 100}), 2026, date(2026, 5, 10))["rows"][0]
        self.assertEqual((row["expectedToDate"], row["paidToDate"], row["balance"]), (400.0, 400.0, 0.0))
        self.assertEqual([c["paid"] for c in row["months"][:4]], [100.0, 0.0, 200.0, 100.0])
        self.assertEqual([c["expected"] for c in row["months"][:4]], [100.0] * 4)

    def test_a_price_that_crept_up_never_hides_a_missed_month(self):
        amounts = {m: 112 for m in range(1, 12) if m != 3}
        row = mre.grid([line(variancePct=5)], posted(amounts), 2026, DEC)["rows"][0]
        self.assertEqual(row["months"][2]["status"], "missed")
        self.assertNotIn("covered", row["months"][2])
        self.assertEqual(row["monthsMissed"], 1)

    def test_part_of_a_month_settled_keeps_its_status(self):
        row = mre.grid([line()], posted({1: 100, 3: 160}), 2026, date(2026, 4, 10))["rows"][0]
        feb, mar = row["months"][1], row["months"][2]
        self.assertEqual((feb["status"], feb["covered"]), ("missed", 60.0))
        self.assertEqual(mar["status"], "paid")       # all of its extra went to February
        self.assertEqual(row["monthsMissed"], 1)

    def test_the_oldest_open_month_is_settled_first(self):
        row = mre.grid([line()], posted({4: 200}), 2026, date(2026, 5, 10))["rows"][0]
        self.assertEqual(statuses(row)[:4], ["covered", "missed", "missed", "paid"])

    def test_paid_ahead_marks_the_coming_month_prepaid(self):
        row = mre.grid([line()], posted({1: 100, 2: 200}), 2026, date(2026, 3, 10))["rows"][0]
        mar = row["months"][2]
        self.assertEqual((mar["status"], mar.get("prepaid"), mar["coveredBy"]), ("upcoming", True, ["2026-02"]))

    def test_a_price_that_jumped_is_not_a_payment_for_next_month(self):
        amounts = {**{m: 255 for m in range(1, 7)}, **{m: 450 for m in range(7, 12)}}
        row = mre.grid([line(expectedAmount=255.0, variancePct=15)], posted(amounts), 2026, date(2026, 12, 1))["rows"][0]
        self.assertEqual(statuses(row)[6:12], ["over"] * 5 + ["upcoming"])
        self.assertFalse(any("applied" in c or "prepaid" in c for c in row["months"]))
        self.assertEqual(row["drift"]["amount"], 450.0)

    def test_extras_from_several_months_never_add_up_to_a_prepaid_month(self):
        row = mre.grid([line()], posted({1: 160, 2: 100, 3: 160}), 2026, date(2026, 4, 10))["rows"][0]
        self.assertEqual(statuses(row)[:4], ["over", "paid", "over", "upcoming"])
        self.assertNotIn("prepaid", row["months"][3])

    def test_a_custom_line_takes_no_catch_up_credits(self):
        # Catch-up credits are a monthly line's. An every-N-months line is judged by
        # its covered periods (Neil, 12/02/2026 - test_mre_cover.py): February's
        # payment covers Feb - Mar, and January no longer reads Missed beside it.
        every_two = line(frequency="custom", frequencyMonths=2)
        row = mre.grid([every_two], posted({2: 100}), 2026, date(2026, 3, 10))["rows"][0]
        self.assertEqual([c["status"] for c in row["months"][:3]], ["none", "paid", "covered"])
        self.assertFalse(any("coveredBy" in c or "applied" in c for c in row["months"]))

    def test_a_payment_after_the_line_ended_settles_its_last_open_month(self):
        ended = line(endDate="2026-03-31")
        row = mre.grid([ended], posted({1: 100, 2: 100, 4: 100}), 2026, date(2026, 5, 10))["rows"][0]
        self.assertEqual((row["months"][2]["status"], row["months"][2]["coveredBy"]), ("covered", ["2026-04"]))
        self.assertEqual(row["months"][3]["appliedTo"], ["2026-03"])

    def test_an_annual_line_keeps_its_own_period_rule(self):
        row = mre.grid([line(frequency="annual", expectedAmount=1200.0)], posted({6: 1200}), 2026, DEC)["rows"][0]
        self.assertEqual(row["months"][5]["status"], "paid")
        self.assertFalse(any("covered" in c or "applied" in c for c in row["months"]))
        self.assertNotIn("drift", row)

    def test_a_line_the_ledger_could_not_answer_for_is_left_alone(self):
        row = mre.grid([line()], {}, 2026, date(2026, 5, 10), unread={PAIR})["rows"][0]
        self.assertEqual(statuses(row)[:4], ["unknown"] * 4)


class LinesSharingAnAccount(unittest.TestCase):
    def two(self) -> list[dict]:
        return [line(id="A", expectedAmount=60.0), line(id="B", expectedAmount=45.8)]

    def test_each_line_gets_its_own_part(self):
        out = mre.grid(self.two(), posted({1: 105.8}), 2026, date(2026, 2, 10))
        a, b = out["rows"]
        self.assertEqual((a["months"][0]["paid"], b["months"][0]["paid"]), (60.0, 45.8))
        self.assertEqual((a["months"][0]["status"], b["months"][0]["status"]), ("paid", "paid"))
        self.assertEqual(out["totals"][0]["paid"], 105.8)       # once, not twice
        self.assertEqual(out["summary"]["paidToDate"], 105.8)

    def test_one_bill_that_did_not_come_is_still_missed(self):
        a, b = mre.grid(self.two(), posted({1: 60}), 2026, date(2026, 2, 10))["rows"]
        self.assertEqual((a["months"][0]["status"], b["months"][0]["status"]), ("paid", "missed"))
        self.assertEqual(b["months"][0]["paid"], 0.0)

    def test_a_posting_that_fits_neither_is_split_by_the_amounts(self):
        parts = mre.split_amount(80.0, self.two(), 2026, 1)
        self.assertEqual(parts, [45.37, 34.63])
        self.assertEqual(round(sum(parts), 2), 80.0)

    def test_a_line_that_has_not_started_takes_nothing(self):
        lines = [line(id="A", expectedAmount=60.0, startDate="2026-04-01"), line(id="B", expectedAmount=45.8)]
        a, b = mre.grid(lines, posted({1: 45.8, 4: 105.8}), 2026, date(2026, 5, 10))["rows"]
        self.assertEqual((a["months"][0]["paid"], b["months"][0]["paid"]), (0.0, 45.8))
        self.assertEqual((a["months"][3]["status"], b["months"][3]["status"]), ("paid", "paid"))

    def test_lines_on_different_accounts_read_as_before(self):
        lines = [line(id="A", expenseAccounts=["6000"]), line(id="B", expenseAccounts=["7000"], expectedAmount=40.0)]
        payments = {PAIR: {"2026-01": {"6000": 100.0, "7000": 40.0}}}
        self.assertEqual(mre.shared_paid(lines, payments, 2026), {})
        a, b = mre.grid(lines, payments, 2026, date(2026, 2, 10))["rows"]
        self.assertEqual((a["months"][0]["paid"], b["months"][0]["paid"]), (100.0, 40.0))

    def test_a_line_alone_reads_as_before(self):
        row = mre.grid([line()], posted({1: 100}), 2026, date(2026, 2, 10))["rows"][0]
        self.assertEqual((row["months"][0]["paid"], row["months"][0]["status"]), (100.0, "paid"))


class AmountDrift(unittest.TestCase):
    def drift(self, amounts: dict, **kw):
        return mre.grid([line(variancePct=5, **kw)], posted(amounts), 2026, DEC)["rows"][0].get("drift")

    def test_three_months_at_a_new_amount_says_so(self):
        amounts = {**{m: 100 for m in range(1, 9)}, 9: 120, 10: 120, 11: 120}
        self.assertEqual(self.drift(amounts), {"amount": 120.0, "from": "2026-09", "months": 3, "expected": 100.0})

    def test_it_names_the_month_the_new_amount_began(self):
        amounts = {**{m: 100 for m in range(1, 7)}, **{m: 120 for m in range(7, 12)}}
        d = self.drift(amounts)
        self.assertEqual((d["from"], d["months"]), ("2026-07", 5))

    def test_a_bill_that_swings_says_nothing(self):
        self.assertIsNone(self.drift({**{m: 100 for m in range(1, 9)}, 9: 120, 10: 150, 11: 110}))

    def test_two_months_is_not_enough(self):
        self.assertIsNone(self.drift({**{m: 100 for m in range(1, 10)}, 10: 120, 11: 120}))

    def test_a_late_payment_is_not_a_new_price(self):
        self.assertIsNone(self.drift({**{m: 100 for m in range(1, 9)}, 10: 200, 11: 100}))

    def test_an_amount_change_already_saved_says_nothing(self):
        amounts = {**{m: 100 for m in range(1, 9)}, 9: 120, 10: 120, 11: 120}
        self.assertIsNone(self.drift(amounts, amountChanges=[{"from": "2026-09-01", "amount": 120.0}]))

    def test_an_ended_line_says_nothing(self):
        amounts = {**{m: 100 for m in range(1, 9)}, 9: 120, 10: 120, 11: 120}
        self.assertIsNone(self.drift(amounts, status="ended", endDate="2026-12-31"))


if __name__ == "__main__":
    unittest.main()
