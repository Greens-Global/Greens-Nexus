"""Accounting reads kept until the next Intacct sync, for every worker, and
prepared after it (acct_store.py; 12/28/2026).

    python -m pytest test_acct_store.py -q      (one file per process)
"""
import asyncio
import os
import shutil
import tempfile
import time
import unittest
from datetime import date

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
_TMP = tempfile.mkdtemp(prefix="acct-store-test-")
os.environ["NEXUS_ACCT_STORE_DIR"] = _TMP

import acct_store as store
import closed_books
from routers import accounting, accounting_dashboard as dash

PNL = "/api/internal/reports/pnl"
Q = {"from": "2026-12-01", "to": "2026-12-28", "location": None}


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.saved = (accounting._acct_get_sync, accounting._ACCT_BASE, accounting._ACCT_KEY, dash._get_sync, dash._BASE, dash._KEY, store._days)
        accounting._ACCT_BASE = dash._BASE = "http://accounting.invalid"
        accounting._ACCT_KEY = dash._KEY = "k"
        self.calls = []

        def upstream(path, params):
            self.calls.append((path, params))
            return {"ok": True, "n": len(self.calls)}
        accounting._acct_get_sync = upstream
        dash._get_sync = lambda params: upstream(store.DASH, params)
        self._reset()

    def tearDown(self):
        (accounting._acct_get_sync, accounting._ACCT_BASE, accounting._ACCT_KEY, dash._get_sync, dash._BASE, dash._KEY, store._days) = self.saved
        self._reset()

    def _reset(self):
        shutil.rmtree(_TMP, ignore_errors=True)
        store._seen = (0.0, {})
        store._noted.clear()
        store._behind.clear()
        accounting._ACCT_SEEN_VERSION = ""
        closed_books.clear()
        self._other_worker()

    def _other_worker(self):
        """A worker that has nothing in its own memory."""
        accounting._ACCT_CACHE.clear()
        dash._CACHE.clear()

    def get(self, params=Q, path=PNL):
        return asyncio.run(accounting._acct_get(path, params))["n"]

    def test_one_read_serves_every_worker_until_the_next_sync(self):
        store.set_version("A")
        self.assertEqual(self.get(), 1)
        self._other_worker()
        self.assertEqual(self.get(), 1)
        store.set_version("B")
        self.assertEqual(self.get(), 2)         # this worker's own memory is dropped too

    def test_no_version_or_an_old_one_keeps_nothing(self):
        self.get()
        self._other_worker()
        self.assertEqual(self.get(), 2)
        store.set_version("A")
        self.get({"from": "2026-01-01", "to": "2026-12-28"})
        store._seen = (time.time(), {"v": "A", "at": time.time() - store.TRUST_SECONDS - 1})
        self._other_worker()
        self.assertEqual(self.get({"from": "2026-01-01", "to": "2026-12-28"}), 4)

    def test_each_question_has_its_own_answer(self):
        """Entity limits are applied to the question before it gets here."""
        store.set_version("A")
        self.assertEqual(self.get({**Q, "location": "15000"}), 1)
        self.assertEqual(self.get({**Q, "location": "30000"}), 2)
        self.assertEqual(self.get(Q), 3)
        self._other_worker()
        self.assertEqual(self.get({**Q, "location": "15000"}), 1)

    def test_an_answer_read_across_a_sync_is_not_kept(self):
        store.set_version("A")
        real = accounting._acct_get_sync

        def slow(path, params):
            store.set_version("B")
            return real(path, params)
        accounting._acct_get_sync = slow
        self.get()
        accounting._acct_get_sync = real
        self._other_worker()
        self.assertEqual(self.get(), 2)

    def test_an_older_answer_is_given_at_once_and_read_again_behind(self):
        store.set_version("A")
        self.get()
        self._other_worker()
        soft, store.SOFT_SECONDS = store.SOFT_SECONDS, 0

        async def run():
            first = (await accounting._acct_get(PNL, Q))["n"]
            await asyncio.gather(*store._tasks)
            return first, (await accounting._acct_get(PNL, Q))["n"]
        try:
            self.assertEqual(asyncio.run(run()), (1, 2))
        finally:
            store.SOFT_SECONDS = soft

    def test_refresh_reads_live(self):
        store.set_version("A")
        self.get()
        self._other_worker()
        token = accounting._ACCT_FRESH.set(True)
        try:
            self.assertEqual(self.get(), 2)
        finally:
            accounting._ACCT_FRESH.reset(token)

    def test_searches_entries_and_shared_tables_are_never_kept(self):
        store.set_version("A")
        for path in ("/api/internal/search", "/api/internal/entry", "/api/internal/sync-status"):
            self.get({"q": "x"}, path)
        asyncio.run(dash._get("tables", {"period": "2026-12"}))
        self.assertEqual([n for n in os.listdir(_TMP) if n.endswith(".z")], [])

    def test_the_dashboard_shares_too_and_a_change_forgets(self):
        store.set_version("A")
        ask = lambda **k: asyncio.run(dash._get("entities", {}, **k))["n"]      # noqa: E731
        self.assertEqual(ask(), 1)
        self._other_worker()
        self.assertEqual(ask(), 1)
        self._other_worker()
        self.assertEqual(ask(fresh_by="a@example.com"), 2)
        store.forget("entities")
        self._other_worker()
        self.assertEqual(ask(), 3)

    def test_dates_move_with_the_calendar(self):
        days = [date(2026, 12, 28)]
        t = store.as_template({"from": "2026-12-01", "to": "2026-12-28", "location": "15000", "book": None}, days)
        self.assertEqual(t, {"from": "{month}", "to": "{today}", "location": "15000"})
        self.assertEqual(store.fill(t, date(2027, 1, 4)), {"from": "2027-01-01", "to": "2027-01-04", "location": "15000"})
        self.assertEqual(store.as_template({"from": "2026-04-01", "to": "2026-06-30"}, days), {"from": "2026-04-01", "to": "2026-06-30"})
        self.assertEqual(store.fill({"asof": "{today_ago}"}, date(2028, 2, 29)), {"asof": "2027-02-28"})

    def test_a_sync_prepares_what_people_used(self):
        store._days = lambda: [date(2026, 12, 28)]
        store.set_version("A")
        self.get()
        self.get({"q": "secret words"}, "/api/internal/search")
        shown = open(os.path.join(_TMP, "used.log"), encoding="utf-8").read()
        self.assertNotIn("secret", shown)
        store._write(store._p("version.json"), b'{"v": "A", "at": 0}')
        store._seen = (0.0, {})
        self.calls.clear()

        async def status():
            return {"last_success_at": "B"}
        self.assertTrue(asyncio.run(store.tick(status, accounting.read_live)))
        self.assertEqual([c[1] for c in self.calls], [{"from": "2026-12-01", "to": "2026-12-28"}])
        self._other_worker()
        self.get()
        self.assertEqual(len(self.calls), 1)                                    # ready: nobody waited
        self.assertFalse(asyncio.run(store.tick(status, accounting.read_live)))  # asked once a minute at most

    def test_one_worker_prepares_and_an_idle_day_prepares_nothing(self):
        self.assertTrue(store._claim())
        self.assertFalse(store._claim())
        store._release()
        self.assertTrue(store._claim())
        store._release()
        line = '["%s", {"to": "{today}"}]' % PNL
        self.assertEqual(len(store.to_warm({line: int(time.time())}, [date(2026, 12, 28)])), 1)
        self.assertEqual(store.to_warm({line: int(time.time() - store.IDLE_SECONDS - 5)}, [date(2026, 12, 28)]), [])


if __name__ == "__main__":
    unittest.main()
