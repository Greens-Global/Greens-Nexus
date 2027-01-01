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

class SameMomentTests(unittest.TestCase):
    """Two events of one kind at the same moment read the same version, took
    the same key, and the second email was dropped as already sent."""

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskEmailLog, models.TaskActivity, models.NexusSetting):
            self.db.query(m).delete()
        self.db.add(models.Task(id="same", title="Same", code="TASK-9", assignee_email=WHO, assignee_emails=[WHO],
                                created_at="2026-12-01T00:00:00+00:00", modified_at="2026-12-01T00:00:00+00:00"))
        self.db.commit()
        self.addCleanup(self.db.close)

    def test_both_mentions_are_sent(self):
        sent, real = [], task_notify._next_event_version

        def version(db, task_id, kind):
            v = real(db, task_id, kind)
            with mock.patch.object(task_notify, "_next_event_version", real):
                task_notify.notify_task_event("same", "mentioned", "neil@greensglobal.com",
                                              comment_body="<p>second</p>", mentioned=[WHO])
            return v
        with mock.patch.object(task_notify, "_next_event_version", version), \
             mock.patch.object(task_notify.graph_mail, "send_mail",
                               side_effect=lambda **kw: sent.append(kw["html"]) or {"messageId": "m"}):
            task_notify.notify_task_event("same", "mentioned", "neil@greensglobal.com",
                                          comment_body="<p>first</p>", mentioned=[WHO])
        self.assertEqual(sorted("first" if "first" in h else "second" for h in sent), ["first", "second"])

    def test_an_error_is_logged_after_a_failed_write(self):
        """The failed write left the session unusable, so the error row was lost too."""
        def clash(db, **kw):
            for _ in range(2):
                db.add(models.TaskEmailLog(id=str(len(db.new)) + "x", idempotency_key="same-key"))
            db.commit()
        with mock.patch.object(task_notify, "_send_one", clash):
            task_notify.notify_task_event("same", "mentioned", "neil@greensglobal.com",
                                          comment_body="<p>x</p>", mentioned=[WHO])
        [row] = self.db.query(models.TaskActivity).filter_by(type="notify_error").all()
        self.assertIn("mentioned", row.detail)


class RetryTests(unittest.TestCase):
    """What a second try sends (the 01/01/2027 review)."""

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskEmailLog, models.TaskActivity, models.NexusSetting):
            self.db.query(m).delete()
        self.db.commit()
        self.addCleanup(self.db.close)
        self.mails = []
        p = mock.patch.object(task_notify.graph_mail, "send_mail",
                              side_effect=lambda **kw: self.mails.append(kw) or {"messageId": "m", "internetMessageId": "<2@x>"})
        p.start()
        self.addCleanup(p.stop)

    def _failed(self, **kw):
        base = dict(id="r1", task_id="gone", task_code="TASK-1", event_type="deleted", idempotency_key="k1",
                    recipient=WHO, subject="Deleted", html="<p>as written</p>", status="failed", attempts=1,
                    error="Graph 503", created_at="2026-12-31T00:00:00+00:00", updated_at="2026-12-31T00:00:00+00:00")
        self.db.add(models.TaskEmailLog(**{**base, **kw}))
        self.db.commit()

    def _row(self):
        self.db.expire_all()
        return self.db.query(models.TaskEmailLog).one()

    def test_a_deleted_email_goes_out_as_it_was_written(self):
        self._failed()
        task_notify._retry_failed_once(self.db)
        self.assertEqual([m["html"] for m in self.mails], ["<p>as written</p>"])
        self.assertEqual(self._row().status, "sent")

    def test_an_email_about_a_task_that_is_gone_is_closed_for_good(self):
        self._failed(event_type="assigned")
        for _ in range(2):
            task_notify._retry_failed_once(self.db)
        self.assertEqual(self.mails, [])
        self.assertEqual(self._row().attempts, task_notify.MAX_ATTEMPTS)

    def test_one_given_up_on_long_ago_is_closed_not_sent(self):
        self._failed(error="Task no longer exists (nothing left to retry from)")
        task_notify._retry_failed_once(self.db)
        self.assertEqual(self.mails, [])
        self.assertEqual(self._row().attempts, task_notify.MAX_ATTEMPTS)

    def test_a_batch_keeps_its_copies_and_reply_address(self):
        task_notify.save_settings(self.db, {"defaultCc": ["boss@greensglobal.com"],
                                            "inboundMailbox": "tasks@greensglobal.com"}, "t")
        self._failed(event_type="batch", task_id="11111111-1111-1111-1111-111111111111")
        task_notify._retry_failed_once(self.db)
        [m] = self.mails
        self.assertEqual(m["cc"], ["boss@greensglobal.com"])
        self.assertTrue(m["reply_to"].startswith("tasks+11111111111111111111111111111111."), m["reply_to"])
        self.assertEqual(self._row().internet_message_id, "<2@x>")


if __name__ == "__main__":
    unittest.main()
