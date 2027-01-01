"""Intercompany balances from the ledger: which entity an account is for, and
both sides of each pair."""
import unittest

from accounting_intercompany import entity_of, pair_up

ENTITIES = {"100": "Alpha Holdings, Inc.", "200": "Alpha Holdings India, LLC", "300": "Beta Family Limited Partnership",
            "400": "Gamma Inv1, LLC.", "500": "Ann & Bob Sample", "600": "Gamma Investments, LLC."}


def row(entity, no, title, debit=0, credit=0, group="Intercompany Receivable"):
    return {"bucket": entity, "account_no": no, "title": title, "debit": debit, "credit": credit, "group": group}


class Entity(unittest.TestCase):
    def test_by_its_words(self):
        for title, code in (("Alpha Holdings (AR)", "100"), ("Alpha Holdings India (AP)", "200"), ("Beta FLP (AR)", "300"), ("Gamma Inv1, LLC. (AR)", "400"),
                            ("Gamma Investments 1 (AR)", "400"), ("Gamma Investments (AR)", "600"), ("Ann & Bob (AR)", "500"), ("Ann & Bob Sample (AP)", "500")):
            self.assertEqual(entity_of("1", title, ENTITIES), code, title)

    def test_never_a_guess(self):
        for title in ("Ann (AR)", "Ann Sample (AR)", "Gamma Storage LLC", "Somebody Else (AR)", "(AR)", "Alpha (AR)"):
            self.assertEqual(entity_of("1", title, ENTITIES), "", title)


class Pairs(unittest.TestCase):
    def test_both_accounts_net_and_match_to_the_cent(self):
        got = pair_up([
            row("100", "13003", "Beta FLP (AR)", 300.10, 0), row("100", "21003", "Beta FLP (AP)", 0, 100.05, "Intercompany Payable"),
            row("300", "13001", "Alpha Holdings (AR)", 100.05, 0), row("300", "21001", "Alpha Holdings (AP)", 0, 300.10, "Intercompany Payable"),
        ], ENTITIES)
        [p] = got["pairs"]
        self.assertEqual((p["from_code"], p["to_code"], p["due_from"], p["due_to"], p["difference"]), ("100", "300", 200.05, 200.05, 0))
        self.assertEqual([x["account_no"] for x in p["from_lines"]], ["13003", "21003"])

    def test_one_side_missing_and_both_say_they_owe(self):
        got = pair_up([
            row("500", "13004", "Gamma Inv1 (AR)", 50, 0),
            row("100", "21003", "Beta FLP (AP)", 0, 10), row("300", "21001", "Alpha Holdings (AP)", 0, 25),
        ], ENTITIES)["pairs"]
        self.assertEqual([(p["from_code"], p["to_code"], p["due_from"], p["due_to"], p["difference"]) for p in got],
                         [("500", "400", 50, 0, 50), ("100", "300", -10, 25, -35)])

    def test_what_has_no_second_side(self):
        got = pair_up([
            row("100", "13001", "Alpha Holdings (AR)", 7, 0), row("100", "13099", "Somebody Else (AR)", 9, 0),
            row("100", "15001", "Outside Note - (NR)", 99, 0, "Other Assets"), row("100", "62000", "Rent", 5, 0, "Expense"),
            row("100", "21088", "An Outsider (AP)", 0, 5, "Accounts Payable"), row("300", "13001", "Alpha Holdings (AR)", 5, 5),
        ], ENTITIES)
        self.assertEqual(got["pairs"], [])
        self.assertEqual([(o["account_no"], o["own"], o["balance"]) for o in got["other"]], [("13001", True, 7), ("13099", False, 9)])


class Route(unittest.TestCase):
    def test_reads_the_ledger_through_the_day(self):
        import asyncio
        from unittest.mock import patch
        from routers import accounting, accounting_dashboard
        asked = []

        async def ledger(path, params):
            asked.append((path, params))
            if path.endswith("/locations"):
                return {"entities": [{"code": "100", "name": "Alpha Holdings, Inc.", "parent_code": None}, {"code": "300", "name": ENTITIES["300"], "parent_code": None},
                                     {"code": "101", "name": "A property", "parent_code": "100"}]}
            return {"rows": [row("100", "13003", "Beta FLP (AR)", 5, 0)]}
        with patch.object(accounting, "_acct_get", ledger):
            got = asyncio.run(accounting_dashboard.intercompany("2026-12-31"))
        self.assertEqual((got["asof"], got["pairs"][0]["to_name"]), ("2026-12-31", ENTITIES["300"]))
        self.assertIn(("/api/internal/reports/buckets", {"to": "2026-12-31", "by": "entity"}), asked)
        with self.assertRaises(accounting_dashboard.HTTPException):
            asyncio.run(accounting_dashboard.intercompany("12/31/2026"))


if __name__ == "__main__":
    unittest.main()
