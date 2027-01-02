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

    def test_searches_and_entries_are_never_kept(self):
        store.set_version("A")
        for path in ("/api/internal/search", "/api/internal/entry", "/api/internal/sync-status"):
            self.get({"q": "x"}, path)
        self.assertFalse(store.keeps(store.PARTNERS, {"kind": "vendor", "search": "x"}))
        self.assertTrue(store.keeps(store.PARTNERS, {"kind": "vendor", "search": None}))
        self.assertEqual([n for n in os.listdir(_TMP) if n.endswith(".z")], [])

    def test_the_teams_own_tables_are_shared_until_somebody_changes_them(self):
        store.set_version("A")
        ask = lambda: asyncio.run(dash._get("tables", {"period": "2026-12"}))["n"]      # noqa: E731
        self.assertEqual(ask(), 1)
        self._other_worker()
        self.assertEqual(ask(), 1)
        store.forget("tables")                  # another worker's write: this one's memory is not read either
        self.assertEqual(ask(), 2)

    def test_a_read_begun_before_a_change_is_not_kept_after_it(self):
        store.set_version("A")
        real = dash._get_sync

        def slow(params):
            store.forget("tables")
            return real(params)
        dash._get_sync = slow
        asyncio.run(dash._get("tables", {"period": "2026-12"}))
        dash._get_sync = real
        self.assertEqual(asyncio.run(dash._get("tables", {"period": "2026-12"}))["n"], 2)

    def _next_minute(self):
        at = int(time.time() - store.POLL_SECONDS - 1)
        store._write(store._p("version.json"), b'{"v": "A", "at": %d}' % at)
        store._seen = (0.0, {})

    def test_everyone_keeps_the_last_figures_until_the_new_ones_are_ready(self):
        store.set_version("A")
        self.get()
        self._next_minute()
        seen = []

        async def status():
            return {"last_success_at": "B", "partners_synced_at": "P"}

        async def read(path, params):
            await accounting.read_live(path, params)
            self._other_worker()
            seen.append((store.version(), (await store.get(path, params))[1]["n"]))
            # what somebody opens meanwhile is answered from the last ledger
            seen.append((await asyncio.create_task(accounting._acct_get(PNL, Q)))["n"])
        store._days = lambda: [date(2026, 12, 28)]
        self.assertTrue(asyncio.run(store.tick(status, read)))
        self.assertEqual(seen, [("A", 1), 1])
        self.assertEqual((store.version(), self.get(), len(self.calls)), ("B", 2, 2))
        self.assertEqual(store.sync_status()["partners_synced_at"], "P")

    def test_a_refresh_or_a_push_asks_intacct_once_and_again_when_one_was_under_way(self):
        store.set_version("A")
        asked, says = [], [{"started": False}, {"started": True}]

        async def status():
            return {"last_success_at": "A"}

        async def start():
            asked.append(1)
            return says.pop(0)

        def tick():
            asyncio.run(store.tick(status, accounting.read_live, start))
        tick()
        self.assertEqual(len(asked), 0)          # nobody asked
        store.want_sync()
        tick()
        tick()
        self.assertEqual(len(asked), 1)          # one a minute at most
        gap, store.SYNC_GAP = store.SYNC_GAP, 0
        try:
            tick()
            tick()
        finally:
            store.SYNC_GAP = gap
        self.assertEqual(len(asked), 2)          # the first had one under way; the second took it

    def test_the_refresh_button_starts_a_sync_and_says_what_it_was_before(self):
        store.set_version("A")
        status = {"last_success_at": "S", "last_sync_at": "L", "last_sync_ok": False, "last_sync_error": "<xml>", "auto_sync": True}
        started = []
        saved = accounting._acct_get_sync, accounting.start_sync
        accounting._acct_get_sync = lambda path, params: dict(status)
        accounting.start_sync = lambda: started.append(1) or {"started": True}
        try:
            self.assertEqual(accounting.ledger_sync_start(), {"lastSuccessAt": "S", "lastSyncAt": "L", "ok": False,
                                                              "running": False, "auto": True, "started": True})
            self.assertEqual(store._poll_seconds(), 15.0)            # its version is looked for sooner
            self.assertNotIn("<xml>", str(accounting.ledger_sync_status()))
            status["auto_sync"] = False                              # switched off is somebody's decision
            self.assertFalse(accounting.ledger_sync_start()["started"])
        finally:
            accounting._acct_get_sync, accounting.start_sync = saved
        self.assertEqual(len(started), 1)

    def test_a_refresh_with_no_accounting_service_is_a_424_never_a_500(self):
        accounting._acct_get_sync = self.saved[0]                # the real one, not setUp's
        base = accounting._ACCT_BASE
        try:
            for url in ("", "http://127.0.0.1:9"):          # not set up (dev), and not answering
                accounting._ACCT_BASE = url
                for ask in (accounting.ledger_sync_start, accounting.ledger_sync_status):
                    with self.assertRaises(accounting.HTTPException) as e:
                        ask()
                    self.assertEqual(e.exception.status_code, 424)
        finally:
            accounting._ACCT_BASE = base

    def test_an_accounting_service_that_cannot_be_asked_changes_nothing(self):
        store.set_version("A")

        async def status():
            return {"last_success_at": "A"}

        async def start():
            raise RuntimeError("405")
        store.want_sync()
        asyncio.run(store.tick(status, accounting.read_live, start))
        self.assertEqual(store.version(), "A")
        self.assertLessEqual(store._wanted(), store._read_json(store._p("asked.json"))["for"])

    def test_every_accounting_answer_says_which_ledger_it_is_from(self):
        async def app(scope, receive, send):
            await send({"type": "http.response.start", "status": 200, "headers": []})

        def mark(path):
            sent = []

            async def send(m):
                sent.append(m)
            asyncio.run(accounting.LedgerVersion(app)({"type": "http", "path": path}, None, send))
            return dict(sent[0]["headers"]).get(b"x-ledger-version")
        self.assertIsNone(mark("/accounting/mre"))
        store.set_version("A")
        a = mark("/accounting/mre")
        store.set_version("B")
        self.assertTrue(a and a != mark("/leasing/rent-roll"))
        self.assertIsNone(mark("/tasks"))

    def test_the_slowest_is_prepared_first_and_a_screens_own_reads_are_left_out(self):
        store.set_version("A")
        slow, quick = {**Q, "location": "1"}, {**Q, "location": "2"}
        for q, ms in ((quick, 200), (slow, 4000)):
            store.note(PNL, q)
            store.took(PNL, q, ms)
        with store.quiet():
            store.note(PNL, {**Q, "location": "3"})
        self.assertEqual([p["location"] for _path, p in store.to_warm(store._used(), [date(2026, 12, 28)])], ["1", "2"])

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

    def test_a_read_that_keeps_failing_is_left_alone_until_somebody_asks(self):
        """01/01/2027: one report past the time limit failed again after every sync, all day."""
        store._days = lambda: [date(2026, 12, 28), date(2026, 12, 29)]      # California and India: one question, two days
        ok, bad = {"to": "2026-12-28", "location": "1"}, {"to": "2026-12-28", "location": "2"}
        store.note(PNL, ok)
        store.note(PNL, bad)
        broken, asked = {"2"}, []

        async def read(path, params):
            asked.append(params["location"])
            if params["location"] in broken:
                raise TimeoutError
            store.took(path, params, 10)

        def sync():
            asked.clear()
            asyncio.run(store.warm(read))
            return sorted(set(asked))
        self.assertEqual([sync(), sync(), sync(), sync()], [["1", "2"], ["1", "2"], ["1"], ["1"]])
        store._noted.clear()
        store.note(PNL, bad)                                                # somebody opens it again
        self.assertEqual(sync(), ["1", "2"])
        broken.clear()
        self.assertEqual([sync(), sync(), sync()], [["1", "2"]] * 3)        # it works: the failures are forgotten

    def test_one_worker_prepares_and_an_idle_day_prepares_nothing(self):
        self.assertTrue(store._claim())
        self.assertFalse(store._claim())
        store._release()
        self.assertTrue(store._claim())
        store._release()
        line = '["%s", {"to": "{today}"}]' % PNL
        self.assertEqual(len(store.to_warm({line: [int(time.time()), 0]}, [date(2026, 12, 28)])), 1)
        self.assertEqual(store.to_warm({line: [int(time.time() - store.IDLE_SECONDS - 5), 0]}, [date(2026, 12, 28)]), [])


if __name__ == "__main__":
    unittest.main()
