"""A second email of the same kind about a task is not swallowed (12/16/2026).

Task emails that are a "version bump" (a new event of a kind, not a reminder
keyed on the day) carry `<task>:<kind>:<version>:<person>` as their
idempotency key, the version read back from the newest log row of that kind.
The log row always stored version 0, so the version read was 1 every time:
the second "Reopened" email about a task carried the first one's key and was
dropped as already sent.

    python -m pytest test_task_email_versions.py
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import database  # noqa: E402
import models  # noqa: E402
import task_notify  # noqa: E402

WHO = "casey@greens.test"


class EmailVersions(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()

    def setUp(self):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        self.db = database.SessionLocal()
        for m in (models.TaskEmailLog, models.TaskActivity):
            self.db.query(m).delete()
        self.db.commit()
        self.mail = mock.patch("graph_mail.send_mail", return_value={"messageId": "m"})
        self.sent = self.mail.start()

    def tearDown(self):
        self.mail.stop()
        self.db.close()

    def _event(self, kind="reopened", who=WHO):
        version = task_notify._next_event_version(self.db, "t1", kind)
        task_notify._send_one(self.db, task_id="t1", task_code="TASK-1", event_type=kind,
                              idem_suffix=str(version), recipient=who, role="assignee",
                              subject="s", html="<p>h</p>", cfg={}, event_version=version)
        return version

    def test_each_event_of_a_kind_gets_the_next_version_and_its_own_email(self):
        self.assertEqual([self._event(), self._event(), self._event()], [1, 2, 3])
        self.assertEqual(self.sent.call_count, 3)
        rows = self.db.query(models.TaskEmailLog).order_by(models.TaskEmailLog.event_version).all()
        self.assertEqual([r.event_version for r in rows], [1, 2, 3])
        self.assertEqual(len({r.idempotency_key for r in rows}), 3)

    def test_versions_are_counted_per_kind(self):
        self._event("reopened")
        self.assertEqual(self._event("completed"), 1)

    def test_the_same_event_sent_twice_to_one_person_is_still_one_email(self):
        for _ in range(2):
            task_notify._send_one(self.db, task_id="t1", task_code="TASK-1", event_type="reopened",
                                  idem_suffix="1", recipient=WHO, role="assignee",
                                  subject="s", html="<p>h</p>", cfg={}, event_version=1)
        self.assertEqual(self.sent.call_count, 1)

    def test_an_email_sent_before_the_fix_does_not_swallow_the_next(self):
        """The 12/17/2026 review: a row from before 12/16/2026 stored 0 but was
        keyed ":1:", so the next email of that kind read version 1 again, took
        the old key and was dropped as already sent - every time."""
        task_notify._send_one(self.db, task_id="t1", task_code="TASK-1", event_type="reopened",
                              idem_suffix="1", recipient=WHO, role="assignee",
                              subject="s", html="<p>h</p>", cfg={})          # stored as version 0
        self.sent.reset_mock()
        self.assertEqual([self._event(), self._event()], [2, 3])
        self.assertEqual(self.sent.call_count, 2)

    def test_a_reminder_keyed_on_the_day_keeps_version_zero(self):
        task_notify._send_one(self.db, task_id="t1", task_code="TASK-1", event_type="overdue",
                              idem_suffix="2026-12-16", recipient=WHO, role="assignee",
                              subject="s", html="<p>h</p>", cfg={})
        self.assertEqual(self.db.query(models.TaskEmailLog).one().event_version, 0)


if __name__ == "__main__":
    unittest.main()
