"""A statement of a period Intacct has closed is read once and kept
(closed_books.py; Neil, 12/2026); anything open, unknown, just closed or
reopened is read again, as before.

    python -m pytest test_closed_books.py -q      (one file per process)
"""
import asyncio
import os
import time
import unittest

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import closed_books
import intacct_client
from routers import accounting, accounting_ask_review, accounting_entry_edit

PNL = "/api/internal/reports/pnl"
PARENTS = {"15000": "", "15001": "15000", "30000": ""}
OPENS = {"15000": "2026-07-01", "30000": "2026-04-01"}
Q1 = {"from": "2026-01-01", "to": "2026-03-31"}
JUNE = {"from": "2026-06-01", "to": "2026-06-30"}


class ClosedBooksTests(unittest.TestCase):
    def setUp(self):
        self.saved = (accounting._acct_get_sync, accounting._ACCT_BASE, accounting._ACCT_KEY, intacct_client.configured,
                      accounting_entry_edit._opens, accounting_ask_review._location_parents)
        accounting._ACCT_BASE, accounting._ACCT_KEY = "http://accounting.invalid", "k"
        intacct_client.configured = lambda: False
        self.calls = 0

        def upstream(path, params):
            self.calls += 1
            return {"ok": True, "rows": [{"account_no": "40000", "amount": self.calls}]}
        accounting._acct_get_sync = upstream
        self._reset()
        now = time.monotonic()
        closed_books.learn(OPENS, PARENTS, now - closed_books.SETTLE_SECONDS - 10)      # closed a while ago
        closed_books.learn(OPENS, PARENTS, now)                                        # and still so

    def tearDown(self):
        (accounting._acct_get_sync, accounting._ACCT_BASE, accounting._ACCT_KEY, intacct_client.configured,
         accounting_entry_edit._opens, accounting_ask_review._location_parents) = self.saved
        self._reset()

    def _reset(self):
        closed_books.clear()
        closed_books._task = None
        accounting._ACCT_CACHE.clear()

    def read(self, params, path=PNL):
        """One read after the 5-minute keep has passed."""
        accounting._ACCT_CACHE.clear()
        return asyncio.run(accounting._acct_get(path, params))

    def twice(self, params, path=PNL):
        self.calls = 0
        first, second = self.read(params, path), self.read(params, path)
        if self.calls == 1:
            self.assertEqual(first, second)
        return self.calls

    def test_a_closed_period_is_read_once(self):
        self.assertEqual(self.twice({**JUNE, "location": "15000"}), 1)
        self.assertEqual(self.twice({**JUNE, "location": "15001"}), 1)       # a location under the entity
        self.assertEqual(self.twice({"asof": "2026-06-30", "location": "15000"}, "/api/internal/reports/balance-sheet"), 1)
        self.assertEqual(self.twice(Q1), 1)                                  # every entity

    def test_an_open_period_is_always_read_again(self):
        self.assertEqual(self.twice({"from": "2026-01-01", "to": "2026-07-01", "location": "15000"}), 2)
        self.assertEqual(self.twice({**JUNE, "locations": "15000,30000"}), 2)     # one of them is open
        self.assertEqual(self.twice(JUNE), 2)

    def test_not_known_is_not_closed(self):
        self.assertEqual(self.twice({**Q1, "location": "99000"}), 2)
        closed_books._books["at"] -= closed_books.TRUST_SECONDS
        self.assertEqual(self.twice(Q1), 2)
        closed_books.clear()
        self.assertEqual(self.twice(Q1), 2)

    def test_only_statements_are_kept(self):
        self.assertEqual(self.twice({**Q1, "account": "40000"}, "/api/internal/search"), 2)

    def test_a_reopened_period_is_read_again_also_once_it_closes_again(self):
        q = {**JUNE, "location": "15000"}
        self.read(q)
        closed_books.learn({**OPENS, "15000": "2026-06-01"}, PARENTS, time.monotonic())
        self.assertEqual(self.read(q)["rows"][0]["amount"], 2)
        closed_books.learn(OPENS, PARENTS, time.monotonic())
        self.assertEqual(self.read(q)["rows"][0]["amount"], 3)
        self.assertEqual(self.read(q)["rows"][0]["amount"], 4)               # just closed: the last entries may be on their way

    def test_refresh_reads_past_the_copy_and_replaces_it(self):
        self.read(Q1)
        token = accounting._ACCT_FRESH.set(True)
        try:
            self.assertEqual(self.read(Q1)["rows"][0]["amount"], 2)
        finally:
            accounting._ACCT_FRESH.reset(token)
        self.assertEqual(self.read(Q1)["rows"][0]["amount"], 2)

    def test_a_copy_lasts_a_day_at_most(self):
        self.read(Q1)
        for k, (at, blob) in list(closed_books._copies.items()):
            closed_books._copies[k] = (at - closed_books.KEEP_SECONDS, blob)
        self.assertEqual(self.read(Q1)["rows"][0]["amount"], 2)

    def test_intacct_is_asked_beside_the_read(self):
        closed_books.clear()
        intacct_client.configured = lambda: True

        async def opens():
            return OPENS

        async def parents():
            return PARENTS
        accounting_entry_edit._opens, accounting_ask_review._location_parents = opens, parents

        async def go():
            await accounting._acct_get(PNL, Q1)
            await closed_books._task
        asyncio.run(go())
        self.assertEqual(closed_books._books["opens"], OPENS)


if __name__ == "__main__":
    unittest.main()
