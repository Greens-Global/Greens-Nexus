"""An index the models declare must reach a database that already exists
(11/29/2026, Nexus Speed Plan phase 1).

create_all builds a NEW table with its indexes and never adds one to a table
that is already there, so an `index=True` put on a column later - or a table
rebuilt by the slot-exhaustion repair - left production without 55 of them;
`tasks` had none of its own. `main._ensure_model_indexes` closes that gap on
every boot, and the recurring-task scan stops loading tasks whose rule is the
JSON value null.

Uses a throwaway SQLite file. No network.

Run alone: python -m pytest test_model_indexes.py
"""
import atexit
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
atexit.register(lambda: os.path.exists(_tmp_db.name) and os.unlink(_tmp_db.name))

from sqlalchemy import Column, Index, MetaData, String, Table, null, text  # noqa: E402

import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import schema_guard  # noqa: E402
from routers.tasks import _has_recurrence  # noqa: E402
from routers.task_util import gen_id, now_iso  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

NEW = ("ix_tasks_modified_at", "ix_time_punches_email_at", "ix_time_punches_at",
       "ix_time_punches_lower_email_at", "ix_time_punches_edit_pending",
       "ix_time_bod_email_kind_date", "ix_time_bod_unsent",
       "ix_scheduled_shifts_lower_email_date", "ix_time_screenshots_email_at",
       "ix_time_screenshots_date_email", "ix_time_screenshots_at",
       "ix_notif_recipient_created", "ix_task_email_log_retry")


def _names(conn) -> set:
    return {r[0] for r in conn.execute(text("SELECT name FROM sqlite_master WHERE type = 'index'")).all()}


class EnsureModelIndexesTests(unittest.TestCase):
    def test_a_new_database_has_every_one_and_the_pass_sends_nothing(self):
        with database.engine.connect() as conn:
            have = _names(conn)
            for name in NEW:
                self.assertIn(name, have)
            self.assertEqual(main._ensure_model_indexes(conn), 0)

    def test_an_index_the_table_lost_comes_back_once(self):
        lost = ("ix_tasks_project_id", "ix_tasks_assignee_email", "ix_time_punches_lower_email_at",
                "ix_time_bod_unsent", "ix_task_email_log_retry")
        with database.engine.connect() as conn:
            for name in lost:
                conn.execute(text(f"DROP INDEX IF EXISTS {name}"))
            conn.commit()
            self.assertFalse(set(lost) & _names(conn))
            self.assertEqual(main._ensure_model_indexes(conn), len(lost))
            self.assertTrue(set(lost) <= _names(conn))
            self.assertEqual(main._ensure_model_indexes(conn), 0)
            # A partial index keeps its WHERE, an expression index its lower().
            sql = dict(conn.execute(text("SELECT name, sql FROM sqlite_master WHERE type = 'index'")).all())
            self.assertIn("sent = 0", sql["ix_time_bod_unsent"])
            self.assertIn("lower(employee_email)", sql["ix_time_punches_lower_email_at"])

    def test_the_startup_pass_runs_it(self):
        with database.engine.connect() as conn:
            conn.execute(text("DROP INDEX IF EXISTS ix_tasks_parent_task_id"))
            conn.commit()
        main._run_migrations()
        with database.engine.connect() as conn:
            self.assertIn("ix_tasks_parent_task_id", _names(conn))

    def test_a_unique_index_is_never_built_by_the_pass(self):
        # Built over rows that already repeat it would fail, and which row is
        # the real one is a person's call.
        with database.engine.connect() as conn:
            conn.execute(text("DROP INDEX IF EXISTS ux_task_time_running"))
            conn.commit()
            try:
                main._ensure_model_indexes(conn)
                self.assertNotIn("ux_task_time_running", _names(conn))
            finally:
                for idx in models.Base.metadata.tables["task_time_entries"].indexes:
                    if idx.name == "ux_task_time_running":
                        idx.create(bind=conn, checkfirst=True)
                conn.commit()

    def test_a_table_the_database_does_not_have_is_skipped(self):
        extra = Table("zz_not_created_here", models.Base.metadata, Column("id", String, primary_key=True),
                      Column("k", String, index=True))
        try:
            with database.engine.connect() as conn:
                self.assertEqual(main._ensure_model_indexes(conn), 0)
        finally:
            models.Base.metadata.remove(extra)


class FingerprintTests(unittest.TestCase):
    def test_an_index_added_to_a_model_changes_the_fingerprint(self):
        md = MetaData()
        t = Table("a", md, Column("id", String, primary_key=True), Column("k", String))
        before = schema_guard.compute_fingerprint("src", md)
        Index("ix_a_k", t.c.k)
        self.assertNotEqual(before, schema_guard.compute_fingerprint("src", md))


class RecurrenceScanTests(unittest.TestCase):
    def test_only_a_task_with_a_rule_is_read(self):
        db = database.SessionLocal()
        try:
            rule, json_null, sql_null = gen_id(), gen_id(), gen_id()
            db.add(models.Task(id=rule, title="Has a rule", created_at=now_iso(),
                               recurrence={"freq": "daily"}))
            db.add(models.Task(id=json_null, title="Saved with no rule", created_at=now_iso(),
                               recurrence=None))
            db.add(models.Task(id=sql_null, title="Never had one", created_at=now_iso(),
                               recurrence=null()))
            db.commit()
            raw = dict(db.execute(text("SELECT id, recurrence FROM tasks WHERE id IN (:a, :b, :c)"),
                                  {"a": rule, "b": json_null, "c": sql_null}).all())
            self.assertEqual(raw[json_null], "null")     # the JSON value, not SQL NULL
            self.assertIsNone(raw[sql_null])
            ours = models.Task.id.in_([rule, json_null, sql_null])
            old = {t.id for t in db.query(models.Task).filter(ours, models.Task.recurrence.isnot(None))}
            self.assertEqual(old, {rule, json_null})     # what the scan used to load
            new = {t.id for t in db.query(models.Task).filter(ours, _has_recurrence())}
            self.assertEqual(new, {rule})
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
