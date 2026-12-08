"""timeclock.exempt_flags: the three Time Clock exemptions in one pass.

On production every statement is a round trip from Azure to the Supabase
pooler (about 27 ms measured on 12/07/2026), so a list that asked one question
per row was slow however fast each question was. This change keeps the answer
and sends fewer statements; every test compares the new read with the old one.

The clock's status is asked for every 25 seconds from every open tab and
needs all three exemptions (monitoring, BOD, time tracking); one flag at a
time that was up to nine reads.

    python -m pytest test_exempt_flags.py -q
"""
import _items_testkit as kit  # noqa: I001 - first: binds the throwaway database

import unittest

from sqlalchemy import event

import database
import models
from routers import timeclock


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


# ── The three exemptions in one pass ─────────────────────────────────────────

class ExemptFlagsTests(Base):
    def _one_at_a_time(self, email):
        return {f: timeclock._is_exempt(self.db, email, f) for f in timeclock.EXEMPT_FLAGS}

    def test_the_same_answers_as_one_flag_at_a_time(self):
        db = self.db
        db.add(models.NexusGroup(id="g-mon", name="Leadership", monitoring_exempt=1))
        db.add(models.NexusGroup(id="g-bod", name="Field Crew", bod_exempt=1, is_job_role=1))
        db.add(models.NexusGroup(id="g-none", name="Everyone"))
        db.add(models.NexusGroup(id="g-all", name="Exempt From All", monitoring_exempt=1, bod_exempt=1,
                                 time_tracking_exempt=1))
        db.add(models.NexusGroupMember(group_id="g-mon", email=kit.MGR_A))
        db.add(models.NexusGroupMember(group_id="g-none", email=kit.MGR_A))
        db.add(models.NexusGroupMember(group_id="g-bod", email=kit.EMP_A.upper()))
        db.add(models.NexusGroupMember(group_id="g-none", email=kit.EMP_A2))
        db.add(models.NexusGroupMember(group_id="g-all", email=kit.SUP_A))
        # Set on the person, not a group; and both at once.
        db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == kit.EMP_B).update(
            {"time_tracking_exempt": 1})
        db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == kit.MGR_B).update(
            {"monitoring_exempt": 1, "bod_exempt": 1, "time_tracking_exempt": 1})
        db.add(models.NexusGroupMember(group_id="g-bod", email=kit.EMP_B))
        db.commit()
        seen = set()
        for who in [p[0] for p in kit.PEOPLE] + ["nobody@greensglobal.com", "", None, "  " + kit.MGR_A.upper()]:
            got = timeclock.exempt_flags(db, who)
            self.assertEqual(got, self._one_at_a_time(who), who)
            seen.add(tuple(got[f] for f in timeclock.EXEMPT_FLAGS))
        self.assertGreaterEqual(len(seen), 5)   # none, each kind, and all three

    def test_a_deleted_person_is_not_exempt_by_their_own_flag(self):
        db = self.db
        db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == kit.EMP_B).update(
            {"time_tracking_exempt": 1, "deleted_at": "2026-11-01T00:00:00"})
        db.commit()
        self.assertEqual(timeclock.exempt_flags(db, kit.EMP_B), self._one_at_a_time(kit.EMP_B))
        self.assertFalse(timeclock.exempt_flags(db, kit.EMP_B)["time_tracking_exempt"])

    def test_at_most_three_statements(self):
        self.db.add(models.NexusGroup(id="g-mon", name="Leadership", monitoring_exempt=1))
        self.db.add(models.NexusGroupMember(group_id="g-mon", email=kit.MGR_A))
        self.db.commit()
        with Statements() as sent:
            timeclock.exempt_flags(self.db, kit.MGR_A)
        self.assertLessEqual(len(sent), 3, sent.sql)
        with Statements() as old:
            self._one_at_a_time(kit.MGR_A)
        self.assertGreater(len(old), len(sent))


if __name__ == "__main__":
    unittest.main()
