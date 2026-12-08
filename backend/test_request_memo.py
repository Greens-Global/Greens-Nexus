"""request_memo: a value read once per database session (one request).

On production every statement is a round trip from Azure to the Supabase
pooler (about 27 ms measured on 12/07/2026), so a list that asked one question
per row was slow however fast each question was. This change keeps the answer
and sends fewer statements; every test compares the new read with the old one.

The backup-manager roster (every People row and every company) was read five
times over to answer one manager's role check. It is now read once for the
request; anything that session writes clears it, so a read after a write is
always a fresh read.

    python -m pytest test_request_memo.py -q
"""
import _items_testkit as kit  # noqa: I001 - first: binds the throwaway database

import unittest
from unittest import mock

from sqlalchemy import event, text

import backup_manager
import database
import models
import request_memo


class Statements:
    """Count the statements a block sends."""

    def __enter__(self):
        self.sql = []
        event.listen(database.engine, "before_cursor_execute", self._seen)
        return self

    def _seen(self, _conn, _cur, statement, *_rest):
        self.sql.append(statement)

    def __exit__(self, *_exc):
        event.remove(database.engine, "before_cursor_execute", self._seen)

    def __len__(self):
        return len(self.sql)


class Base(unittest.TestCase):
    def setUp(self):
        self.db = kit.fresh()

    def tearDown(self):
        self.db.rollback()
        self.db.close()


# ── Once per request ────────────────────────────────────────────────────────

class RequestMemoTests(Base):
    def _roster_reads(self, sent):
        return [s for s in sent.sql if "FROM nexus_employees" in s and "backup_manager_email" in s]

    def test_the_roster_is_read_once_for_a_request(self):
        with Statements() as sent:
            first = backup_manager.roster(self.db)
            backup_manager.backed_up_by(self.db, kit.MGR_A)
            backup_manager.managed_directly(self.db, kit.MGR_A)
            backup_manager.backup_of(self.db, kit.EMP_A)
            again = backup_manager.roster(self.db)
        self.assertEqual(len(self._roster_reads(sent)), 1)
        self.assertEqual(first, again)
        self.assertEqual(first, backup_manager._read_roster(self.db))

    def test_each_caller_gets_its_own_copy(self):
        people, hr = backup_manager.roster(self.db)
        people.clear()
        hr["made-up"] = "x"
        self.assertEqual(backup_manager.roster(self.db), backup_manager._read_roster(self.db))

    def test_a_write_in_the_same_session_is_seen_at_once(self):
        db = self.db
        self.assertNotIn(kit.EMP_A, backup_manager.backed_up_by(db, kit.MGR_B))
        emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == kit.EMP_A).first()
        emp.backup_manager_email = kit.MGR_B
        db.commit()
        self.assertIn(kit.EMP_A, backup_manager.backed_up_by(db, kit.MGR_B))
        # A bulk update goes around the flush - it clears the memo too.
        db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == kit.EMP_A).update(
            {"backup_manager_email": ""})
        self.assertNotIn(kit.EMP_A, backup_manager.backed_up_by(db, kit.MGR_B))
        db.rollback()
        self.assertIn(kit.EMP_A, backup_manager.backed_up_by(db, kit.MGR_B))
        # And so does a statement written by hand.
        db.execute(text("UPDATE nexus_employees SET backup_manager_email = '' WHERE work_email = :e"),
                   {"e": kit.EMP_A})
        self.assertNotIn(kit.EMP_A, backup_manager.backed_up_by(db, kit.MGR_B))
        db.rollback()

    def test_a_flush_without_a_commit_clears_it(self):
        db = self.db
        backup_manager.roster(db)
        db.add(models.NexusEmployee(id="emp-new", first_name="New", last_name="Hire",
                                    work_email="new.hire@greensglobal.com", manager_email=kit.MGR_A,
                                    company=kit.COA, status="active"))
        db.flush()
        self.assertIn("new.hire@greensglobal.com", backup_manager.roster(db)[0])
        db.rollback()
        self.assertNotIn("new.hire@greensglobal.com", backup_manager.roster(db)[0])

    def test_another_request_reads_for_itself(self):
        backup_manager.roster(self.db)
        other = database.SessionLocal()
        try:
            with Statements() as sent:
                backup_manager.roster(other)
            self.assertEqual(len(self._roster_reads(sent)), 1)
        finally:
            other.close()

    def test_something_that_is_not_a_session_is_just_loaded(self):
        calls = []
        self.assertEqual(request_memo.get(object(), "k", lambda: calls.append(1) or 7), 7)
        self.assertEqual(request_memo.get(mock.Mock(), "k", lambda: calls.append(1) or 7), 7)
        self.assertEqual(len(calls), 2)


if __name__ == "__main__":
    unittest.main()
