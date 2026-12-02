"""Untracked Recurring (12/01/2026) - as tests.

What posts to the ledger most months and has no line on MRE or MRI
(recurring_coverage.untracked): nine of twelve months and 600 in all, a line
on the entity, above it or under it counts as tracked, historical entities
and months outside the window are left out, the typical month, largest first.
And the two routes: one grouped ledger read, entity scope, debt service left
out of MRE, every income account on MRI, and a ledger that does not answer
gives `available: false` instead of an error.

    python -m pytest test_recurring_coverage.py -q
"""
import asyncio
import os
import unittest

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import recurring_coverage as rc
from routers import accounting_leasing, accounting_mre, acct_scan

MONTHS = [f"2025-{m:02d}" for m in range(12, 13)] + [f"2026-{m:02d}" for m in range(1, 12)]
ENTITIES = [{"code": "100", "name": "Parent, LLC.", "parent_code": ""}, {"code": "100-1", "name": "Parcel One", "parent_code": "100"},
            {"code": "200", "name": "Other, LLC.", "parent_code": ""}, {"code": "H300", "name": "Old Co (H)", "parent_code": ""}]


def posting(entity, party, months, amount=100.0, gl="6000", title="Utilities", section="expense", name=""):
    return [{"entity": entity, "account_no": gl, "title": title, "section": section, "party": party, "party_name": name or f"Name {party}",
             "month": m, "debit": amount, "credit": 0, "lines": 1} for m in months]


def spent(r):
    return float(r["debit"]) - float(r["credit"])


def run(rows, covered=()):
    return rc.untracked(rows, ENTITIES, set(covered), amount=spent, months=MONTHS)


class Untracked(unittest.TestCase):
    def test_nine_of_twelve_months_is_recurring(self):
        out = run(posting("200", "V1", MONTHS[:9]) + posting("200", "V2", MONTHS[:8]))
        self.assertEqual([r["partyId"] for r in out["rows"]], ["V1"])
        self.assertEqual(out["untracked"], {"count": 1, "amount": 900.0})
        row = out["rows"][0]
        self.assertEqual((row["months"], row["of"], row["amount"], row["typical"], row["firstMonth"], row["lastMonth"]), (9, 12, 900.0, 100.0, "2025-12", "2026-08"))
        self.assertEqual(row["accounts"], [{"accountNo": "6000", "title": "Utilities"}])

    def test_small_change_is_left_out(self):
        self.assertEqual(run(posting("200", "V1", MONTHS, amount=40.0))["rows"], [])

    def test_a_line_on_the_entity_tracks_it(self):
        out = run(posting("200", "V1", MONTHS), covered={("200", "V1")})
        self.assertEqual((out["rows"], out["tracked"], out["untracked"]), ([], {"count": 1, "amount": 1200.0}, {"count": 0, "amount": 0.0}))

    def test_a_line_on_the_parent_tracks_its_parcel_and_the_other_way(self):
        self.assertEqual(run(posting("100-1", "V1", MONTHS), covered={("100", "V1")})["rows"], [])
        self.assertEqual(run(posting("100", "V1", MONTHS), covered={("100-1", "V1")})["rows"], [])

    def test_a_line_for_another_vendor_or_entity_does_not(self):
        out = run(posting("200", "V1", MONTHS), covered={("200", "V9"), ("100", "V1")})
        self.assertEqual(len(out["rows"]), 1)

    def test_historical_entities_and_other_months_are_left_out(self):
        self.assertEqual(run(posting("H300", "V1", MONTHS))["rows"], [])
        self.assertEqual(run(posting("200", "V1", [f"2024-{m:02d}" for m in range(1, 13)]))["rows"], [])

    def test_largest_first_and_the_typical_month(self):
        rows = posting("200", "V1", MONTHS, amount=100.0) + posting("200", "V2", MONTHS[:9], amount=500.0) + posting("200", "V2", MONTHS[9:], amount=650.0)
        out = run(rows)
        self.assertEqual([r["partyId"] for r in out["rows"]], ["V2", "V1"])
        self.assertEqual(out["rows"][0]["typical"], 650.0)        # the price that just moved is the price now

    def test_the_account_rule_is_the_callers(self):
        rows = posting("200", "V1", MONTHS, gl="62601", title="Mortgage Interest")
        out = rc.untracked(rows, ENTITIES, set(), amount=spent, months=MONTHS, account_ok=lambda r: "interest" not in r["title"].lower())
        self.assertEqual(out["rows"], [])

    def test_ancestors(self):
        self.assertEqual(rc.ancestors("100-1", {"100-1": "100", "100": "50"}), {"100", "50"})
        self.assertEqual(rc.ancestors("63001-10", {}), {"63001"})


class Routes(unittest.TestCase):
    def setUp(self):
        self.keep = (acct_scan.party_months, acct_scan.aggregate_available, accounting_mre._entities, accounting_mre._limit, accounting_mre._load_all,
                     accounting_leasing._entities, accounting_leasing._limit, accounting_leasing._active_leases)
        rc._READS.clear()
        self.reads = []
        months = accounting_mre.coverage_months()

        async def party_months(locations, from_, to, kind, *, sections, **_kw):
            self.reads.append((kind, tuple(sections), from_, to))
            if kind == "vendor":
                return (posting("200", "V1", months, name="Gate Co") + posting("200", "V2", months, gl="62601", title="Mortgage Interest")
                        + posting("100-1", "V3", months) + posting("999", "V4", months))
            return posting("200", "C1", months, gl="40208", title="Management Fees", section="revenue") + posting("200", "C2", months, gl="41101", title="Rental Income", section="revenue")

        async def entities(_scope):
            return ENTITIES

        async def limit(_scope, entity, entities_):
            return entity, entities_

        acct_scan.party_months, acct_scan.aggregate_available = party_months, lambda: True
        accounting_mre._entities = accounting_leasing._entities = entities
        accounting_mre._limit = accounting_leasing._limit = limit
        accounting_mre._load_all = lambda: [{"entityCode": "100", "vendorId": "V3", "status": "active"}, {"entityCode": "200", "vendorId": "V1", "status": "ended"}]
        accounting_leasing._active_leases = lambda: {("200", "C2"): "lease-1"}

    def tearDown(self):
        (acct_scan.party_months, acct_scan.aggregate_available, accounting_mre._entities, accounting_mre._limit, accounting_mre._load_all,
         accounting_leasing._entities, accounting_leasing._limit, accounting_leasing._active_leases) = self.keep

    def test_mre_lists_what_has_no_active_line(self):
        out = asyncio.run(accounting_mre.coverage(scope={"allowed": None}))
        self.assertTrue(out["available"])
        # V1's line is ended, V2 is debt service (Loans), V3 has a line on its parent, V4 is not an entity the caller reads.
        self.assertEqual([(r["entityCode"], r["partyId"], r["partyName"]) for r in out["rows"]], [("200", "V1", "Gate Co")])
        self.assertEqual(out["tracked"]["count"], 1)
        self.assertEqual(self.reads[0][:2], ("vendor", ("cogs", "expense", "other_expense")))

    def test_the_window_is_twelve_complete_months(self):
        months = accounting_mre.coverage_months()
        from datetime import date
        self.assertEqual(len(months), 12)
        self.assertLess(months[-1], date.today().isoformat()[:7])

    def test_the_ledger_is_read_once_for_a_reach(self):
        asyncio.run(accounting_mre.coverage(scope={"allowed": None}))
        asyncio.run(accounting_mre.coverage(scope={"allowed": None}))
        self.assertEqual(len(self.reads), 1)

    def test_mri_lists_every_income_account(self):
        out = asyncio.run(accounting_leasing.coverage(scope={"allowed": None}))
        self.assertEqual([(r["entityCode"], r["partyId"]) for r in out["rows"]], [])       # credit - debit: these test rows are debits
        self.assertTrue(out["available"])

    def test_mri_reads_credits_as_income(self):
        months = accounting_mre.coverage_months()

        async def party_months(locations, from_, to, kind, *, sections, **_kw):
            rows = posting("200", "C1", months, gl="40208", title="Management Fees", section="revenue") + posting("200", "C2", months, gl="41101", title="Rental Income", section="revenue")
            return [{**r, "debit": 0, "credit": r["debit"]} for r in rows]
        acct_scan.party_months = party_months
        out = asyncio.run(accounting_leasing.coverage(scope={"allowed": None}))
        self.assertEqual([(r["entityCode"], r["partyId"], r["accounts"][0]["title"]) for r in out["rows"]], [("200", "C1", "Management Fees")])   # C2 has a lease

    def test_a_ledger_that_does_not_answer_is_not_an_error(self):
        async def down(*_a, **_k):
            raise RuntimeError("accounting service down")
        acct_scan.party_months = down
        self.assertEqual(asyncio.run(accounting_mre.coverage(scope={"allowed": None})), {"available": False})
        self.assertEqual(asyncio.run(accounting_leasing.coverage(scope={"allowed": None})), {"available": False})
        acct_scan.aggregate_available = lambda: False
        self.assertEqual(asyncio.run(accounting_mre.coverage(scope={"allowed": None})), {"available": False})


if __name__ == "__main__":
    unittest.main()
