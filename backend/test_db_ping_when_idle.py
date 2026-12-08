"""database.ping_only_when_idle: the connection check, only after idling.

pool_pre_ping sends "SELECT 1" before every use of a pooled connection - on
production a round trip of about 27 ms each, 31.8 million of them. A
connection handed back healthy a few seconds ago is now used as it is; one
that sat idle, or is brand new, is checked exactly as before, and a failed
check replaces the pool's connections just as pool_pre_ping does.
NEXUS_DB_PING_SKIP_SECONDS=0 puts the check back before every use.

Checked against a real Postgres as well (12/07/2026): a connection the server
dropped while it sat idle past the window is replaced with no error.

    python -m pytest test_db_ping_when_idle.py -q
"""
import _testdb  # noqa: F401, I001 - first: a throwaway database before `database` is imported

import time
import unittest
from unittest import mock

from sqlalchemy import create_engine, text
from sqlalchemy.pool import QueuePool

import database


# ── The connection check, only after idling ─────────────────────────────────

class PingWhenIdleTests(unittest.TestCase):
    def _engine(self, seconds):
        eng = create_engine("sqlite://", poolclass=QueuePool, pool_size=1, max_overflow=0)
        self.pings = []
        self.alive = True
        eng.dialect.do_ping = lambda conn: (self.pings.append(conn), self.alive)[1]
        database.ping_only_when_idle(eng, seconds)
        self.addCleanup(eng.dispose)
        return eng

    def _use(self, eng):
        with eng.connect() as c:
            c.execute(text("SELECT 1"))
            return c.connection.dbapi_connection

    def test_a_new_connection_is_checked_and_a_warm_one_is_not(self):
        eng = self._engine(30)
        self._use(eng)
        self.assertEqual(len(self.pings), 1)          # never used before: checked
        for _ in range(5):
            self._use(eng)
        self.assertEqual(len(self.pings), 1)          # handed back moments ago: used as it is

    def test_one_that_sat_idle_is_checked_again(self):
        eng = self._engine(0.05)
        self._use(eng)
        self._use(eng)
        self.assertEqual(len(self.pings), 1)
        time.sleep(0.12)
        self._use(eng)
        self.assertEqual(len(self.pings), 2)

    def test_a_dead_connection_is_replaced_before_the_request_sees_it(self):
        eng = self._engine(0.05)
        first = self._use(eng)
        time.sleep(0.12)
        self.alive = False                               # the idle connection has died

        def revive(conn):
            self.pings.append(conn)
            alive, self.alive = self.alive, True          # only the old one is dead
            return alive
        eng.dialect.do_ping = revive
        second = self._use(eng)                           # no error reaches the caller
        self.assertIsNot(first, second)
        self.assertGreaterEqual(len(self.pings), 2)

    def test_a_driver_that_raises_on_a_dead_connection_is_replaced_too(self):
        """psycopg2's ping raises OperationalError rather than answering False
        (found against a real Postgres, 12/07/2026)."""
        import sqlite3
        eng = self._engine(0.05)
        first = self._use(eng)
        time.sleep(0.12)
        dead = {"yes": True}

        def ping(conn):
            self.pings.append(conn)
            if dead["yes"]:
                dead["yes"] = False
                raise sqlite3.OperationalError("server closed the connection unexpectedly")
            return True
        eng.dialect.do_ping = ping
        eng.dialect.is_disconnect = lambda err, conn, cursor: "closed the connection" in str(err)
        second = self._use(eng)
        self.assertIsNot(first, second)

    def test_an_error_that_is_not_a_lost_connection_is_not_hidden(self):
        import sqlite3
        eng = self._engine(0.05)
        self._use(eng)
        time.sleep(0.12)

        def ping(conn):
            raise sqlite3.ProgrammingError("something else entirely")
        eng.dialect.do_ping = ping
        with self.assertRaises(Exception) as caught:
            self._use(eng)
        self.assertIn("something else entirely", str(caught.exception))

    def test_the_setting(self):
        with mock.patch.dict("os.environ", {"NEXUS_DB_PING_SKIP_SECONDS": "0"}):
            self.assertEqual(database._ping_skip_seconds(), 0.0)
        with mock.patch.dict("os.environ", {"NEXUS_DB_PING_SKIP_SECONDS": "25"}):
            self.assertEqual(database._ping_skip_seconds(), 25.0)
        with mock.patch.dict("os.environ", {"NEXUS_DB_PING_SKIP_SECONDS": "-3"}):
            self.assertEqual(database._ping_skip_seconds(), 0.0)
        with mock.patch.dict("os.environ", {"NEXUS_DB_PING_SKIP_SECONDS": "soon"}):
            self.assertEqual(database._ping_skip_seconds(), 10.0)
        with mock.patch.dict("os.environ", {"NEXUS_DB_PING_SKIP_SECONDS": ""}):
            self.assertEqual(database._ping_skip_seconds(), 0.0)


if __name__ == "__main__":
    unittest.main()
