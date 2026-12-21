"""The weekly copy of production into dev (Neil, 12/18/2026, dev_copy.py).

The rails always run. The full copy runs against a real throwaway Postgres
when the `pgserver` package is installed (it is not in requirements: a
developer installs it to run this; CI skips that part).
"""
import os
import tempfile
import unittest

import dev_copy


class FakeCursor:
    def __init__(self, settings, has_table=True):
        self.settings, self.has_table, self._last = settings, has_table, None

    def execute(self, q, params=None):
        if "to_regclass" in q:
            self._last = ("x",) if self.has_table else (None,)
        else:
            v = self.settings.get(params[0])
            self._last = (v,) if v is not None else None

    def fetchone(self):
        return self._last


class Rails(unittest.TestCase):
    def test_a_target_without_the_dev_marker_is_refused(self):
        with self.assertRaises(SystemExit):
            dev_copy.check_rails("postgresql://a/prod", "postgresql://b/dev", FakeCursor({}), FakeCursor({}))

    def test_a_source_that_is_dev_is_refused(self):
        dev = FakeCursor({"dev.database": "yes"})
        with self.assertRaises(SystemExit):
            dev_copy.check_rails("postgresql://a/x", "postgresql://b/y", dev, dev)

    def test_the_same_database_twice_is_refused(self):
        with self.assertRaises(SystemExit):
            dev_copy.check_rails("postgresql://a:5432/db", "postgresql://a:5432/db",
                                 FakeCursor({}), FakeCursor({"dev.database": "yes"}))

    def test_production_into_marked_dev_passes(self):
        dev_copy.check_rails("postgresql://a/prod", "postgresql://b/dev", FakeCursor({}), FakeCursor({"dev.database": "yes"}))

    def test_the_private_records_are_never_copied(self):
        for t in ("act_as_sessions", "vault_credentials", "vault_anything_new", "pfs_lines",
                  "hr_incidents", "hr_incident_witnesses", "nexus_push_subscriptions", "task_email_queue"):
            self.assertTrue(dev_copy.is_empty_table(t), t)
        for t in ("tasks", "task_tickets", "nexus_settings", "hr_sign_requests"):
            self.assertFalse(dev_copy.is_empty_table(t), t)


try:
    import pgserver  # noqa: F401
    HAVE_PG = True
except ImportError:
    HAVE_PG = False


SCHEMA = """
CREATE TABLE nexus_settings (key text PRIMARY KEY, value text DEFAULT '', updated_by text DEFAULT '', updated_at text DEFAULT '');
CREATE TABLE task_tickets (id text PRIMARY KEY, title text, confidential_desk text DEFAULT '');
CREATE TABLE task_comments (id serial PRIMARY KEY, task_id text, body text);
CREATE TABLE nexus_notifications (id text PRIMARY KEY, recipient text, ref_id text);
CREATE TABLE hr_sign_requests (id text PRIMARY KEY, title text, documents json, fields json);
CREATE TABLE hr_sign_parties (id text PRIMARY KEY, request_id text, email text);
CREATE TABLE server_sessions (id text PRIMARY KEY, email text);
CREATE TABLE vault_credentials (id text PRIMARY KEY, secret text);
CREATE TABLE ops_tenants (id text PRIMARY KEY, name text, gate_code text);
CREATE TABLE dev_guard_skips (id text PRIMARY KEY, kind text);
CREATE TABLE nexus_groups (id text PRIMARY KEY, name text, allowed_modules text DEFAULT '');
CREATE TABLE nexus_group_members (group_id text, email text, PRIMARY KEY (group_id, email));
"""


@unittest.skipUnless(HAVE_PG, "pgserver is not installed - the full copy is not run")
class FullCopy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import pgserver
        import psycopg2
        cls.dir = tempfile.mkdtemp()
        cls.pg = pgserver.get_server(cls.dir, cleanup_mode="stop")
        base = cls.pg.get_uri()
        conn = psycopg2.connect(base)
        conn.autocommit = True
        for db in ("prod", "dev"):
            conn.cursor().execute(f"DROP DATABASE IF EXISTS {db}")
            conn.cursor().execute(f"CREATE DATABASE {db}")
        conn.close()
        cls.prod = base.replace("/postgres?", "/prod?")
        cls.dev = base.replace("/postgres?", "/dev?")
        for url in (cls.prod, cls.dev):
            c = psycopg2.connect(url)
            c.cursor().execute(SCHEMA)
            c.commit()
            c.close()
        c = psycopg2.connect(cls.prod)
        cur = c.cursor()
        cur.execute("""
          INSERT INTO nexus_settings VALUES ('automations.off', '["prod_only"]', '', ''), ('company.name', 'Greens', '', ''),
                                            ('some.token', 'gAAAAABsecret', '', '');
          INSERT INTO task_tickets VALUES ('t1', 'Broken gate', ''), ('t2', 'My pay question', 'hr');
          INSERT INTO task_comments (task_id, body) VALUES ('t1', 'On it'), ('t2', 'Private'), ('task9', 'A task comment');
          INSERT INTO nexus_notifications VALUES ('n1', 'a@example.com', 't1'), ('n2', 'hr@example.com', 't2');
          INSERT INTO hr_sign_requests VALUES ('r1', 'Offer', '[{"name": "Offer"}]', '[]'),
                                              ('r2', 'Hiring Packet', '[{"name": "W-4", "formKind": "w4"}]', '[]');
          INSERT INTO hr_sign_parties VALUES ('p1', 'r1', 'a@example.com'), ('p2', 'r2', 'b@example.com');
          INSERT INTO server_sessions VALUES ('s1', 'a@example.com');
          INSERT INTO vault_credentials VALUES ('v1', 'enc:abc');
          INSERT INTO ops_tenants VALUES ('o1', 'Pat Lee', 'enc:1234'), ('o2', 'Sam Roe', '');
          INSERT INTO nexus_groups VALUES ('it', 'IT', 'it:full,dev-access:full'), ('pda', 'Dev Access', 'dev-access:full'),
                                          ('ops', 'Operations', 'operations:editor');
          INSERT INTO nexus_group_members VALUES ('it', 'prod-it@example.com'), ('pda', 'prod-only@example.com'),
                                                 ('ops', 'ops@example.com');
        """)
        c.commit()
        c.close()
        c = psycopg2.connect(cls.dev)
        cur = c.cursor()
        cur.execute("""
          INSERT INTO nexus_settings VALUES ('dev.database', 'yes', '', ''), ('automations.off', '["dev_only"]', '', ''),
                                            ('dev.testers', '["it@example.com"]', '', ''), ('company.name', 'Old', '', '');
          INSERT INTO task_tickets VALUES ('old', 'Stale dev ticket', '');
          INSERT INTO dev_guard_skips VALUES ('k1', 'email');
          INSERT INTO server_sessions VALUES ('dev-session', 'it@example.com');
          INSERT INTO nexus_groups VALUES ('dda', 'Dev Access', 'dev-access:full'), ('ops', 'Operations', 'stale:viewer');
          INSERT INTO nexus_group_members VALUES ('dda', 'tester@example.com'), ('ops', 'stale@example.com');
        """)
        c.commit()
        c.close()

    @classmethod
    def tearDownClass(cls):
        cls.pg.cleanup()

    def _q(self, url, q):
        import psycopg2
        c = psycopg2.connect(url)
        try:
            cur = c.cursor()
            cur.execute(q)
            return cur.fetchall()
        finally:
            c.close()

    def _run(self, *args, src=None, dst=None):
        os.environ["NEXUS_COPY_FROM"] = src or self.prod
        os.environ["NEXUS_COPY_TO"] = dst or self.dev
        try:
            return dev_copy.main(list(args))
        finally:
            del os.environ["NEXUS_COPY_FROM"], os.environ["NEXUS_COPY_TO"]

    def test_1_dry_run_writes_nothing(self):
        self.assertEqual(self._run(), 0)
        self.assertEqual(self._q(self.dev, "SELECT id FROM task_tickets"), [("old",)])

    def test_2_production_can_never_be_the_target(self):
        with self.assertRaises(SystemExit):
            self._run("--apply", src=self.dev, dst=self.prod)
        self.assertEqual(self._q(self.prod, "SELECT count(*) FROM task_tickets"), [(2,)])

    def test_3_the_copy(self):
        self.assertEqual(self._run("--apply"), 0)
        q = lambda s: self._q(self.dev, s)  # noqa: E731
        self.assertEqual(q("SELECT id FROM task_tickets ORDER BY id"), [("t1",)])          # Ask HR left out, dev's own gone
        self.assertEqual(q("SELECT body FROM task_comments ORDER BY body"), [("A task comment",), ("On it",)])
        self.assertEqual(q("SELECT id FROM nexus_notifications"), [("n1",)])
        self.assertEqual(q("SELECT id FROM hr_sign_requests"), [("r1",)])                  # the W-4 envelope left out
        self.assertEqual(q("SELECT id FROM hr_sign_parties"), [("p1",)])
        self.assertEqual(q("SELECT id FROM server_sessions"), [("dev-session",)])          # dev's sign-ins kept
        self.assertEqual(q("SELECT id, allowed_modules FROM nexus_groups ORDER BY id"),
                         [("dda", "dev-access:full"), ("it", "it:full"), ("ops", "operations:editor")])
        self.assertEqual(q("SELECT group_id, email FROM nexus_group_members ORDER BY group_id"),
                         [("dda", "tester@example.com"), ("it", "prod-it@example.com"), ("ops", "ops@example.com")])
        self.assertEqual(q("SELECT count(*) FROM vault_credentials"), [(0,)])
        self.assertEqual(q("SELECT gate_code FROM ops_tenants ORDER BY id"), [("",), ("",)])  # encrypted -> blank
        self.assertEqual(q("SELECT id FROM dev_guard_skips"), [("k1",)])                   # dev keeps its own
        settings = dict(q("SELECT key, value FROM nexus_settings"))
        self.assertEqual(settings["automations.off"], '["dev_only"]')
        self.assertEqual(settings["dev.testers"], '["it@example.com"]')
        self.assertEqual(settings["dev.database"], "yes")
        self.assertEqual(settings["company.name"], "Greens")
        self.assertEqual(settings["some.token"], "")
        self.assertTrue(settings["dev.copied_at"])
        self.assertEqual(q("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                           "WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity"), [(0,)])
        import psycopg2
        c = psycopg2.connect(self.dev)
        cur = c.cursor()
        cur.execute("INSERT INTO task_comments (task_id, body) VALUES ('t1', 'new') RETURNING id")
        self.assertGreater(cur.fetchone()[0], 3)                                           # the counter moved on
        c.rollback()
        c.close()


if __name__ == "__main__":
    unittest.main()
