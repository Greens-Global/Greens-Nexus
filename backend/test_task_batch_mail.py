"""Batched task emails (Neil, Sep 24) - task_notify.flush_batches.

"Wait to send the email until after one hour - if 5 tasks get assigned it can
batch it. Relevance is key." Pinned here: what waits and what never does, that
the hour starts at the FIRST event, that five assignments become one email,
that anything no longer true is dropped before sending (and nothing at all is
sent when nothing is left), that a batch of one is the ordinary email, and that
a second flush never re-sends.

Run with: python -m unittest test_task_batch_mail -v
"""
import os
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import database  # noqa: E402
import models  # noqa: E402
import task_notify  # noqa: E402
from routers.task_util import gen_id, now_iso  # noqa: E402

NEIL = "neil@greensglobal.com"
SAGAR = "sagar@greensglobal.com"
OTHER = "other@greensglobal.com"
LATER = date.today() + timedelta(days=10)


class BatchCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except FileNotFoundError:
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskEmailLog, models.TaskEmailQueue, models.NexusSetting,
                  models.TaskActivity, models.TaskNotifyPref):
            self.db.query(m).delete()
        self.db.commit()
        self.sent = []
        self._real_send = task_notify._send_one
        task_notify._send_one = lambda db, **kw: self.sent.append(kw)

    def tearDown(self):
        task_notify._send_one = self._real_send
        self.db.close()

    def _task(self, title="Review pump quote", assignee=SAGAR, **kw):
        kw.setdefault("due_on", LATER.isoformat())
        t = models.Task(id=gen_id(), title=title, code="TASK-1", assignee_email=assignee,
                        assignee_emails=[assignee], follower_emails=kw.pop("follower_emails", [NEIL]), created_by=NEIL,
                        priority=kw.pop("priority", "medium"), completed=False,
                        created_at=now_iso(), modified_at=now_iso(), **kw)
        self.db.add(t)
        self.db.commit()
        return t

    def _event(self, t, event, actor=NEIL, **kw):
        task_notify.notify_task_event(t.id, event, actor, **kw)
        self.db.expire_all()

    def _pending(self):
        return self.db.query(models.TaskEmailQueue).filter_by(status="pending").all()

    def _flush(self, minutes_later=61):
        n = task_notify.flush_batches(self.db, now=datetime.now(timezone.utc) + timedelta(minutes=minutes_later))
        self.db.expire_all()
        return n


class WhatWaitsTests(BatchCase):
    def test_an_assignment_waits_instead_of_mailing(self):
        self._event(self._task(), "assigned")
        self.assertEqual(self.sent, [])
        self.assertEqual([(q.recipient, q.event_type) for q in self._pending()], [(SAGAR, "assigned")])

    def test_a_mention_never_waits(self):
        self._event(self._task(), "mentioned", mentioned=[SAGAR], comment_body="<p>@Sagar look</p>")
        self.assertEqual([s["event_type"] for s in self.sent], ["mentioned"])
        self.assertEqual(self._pending(), [])

    def test_held_events_wait_even_when_due_today_and_go_out_as_one(self):
        """The Cubby sync: dozens of tasks due the day they are made."""
        for i in range(12):
            self._event(self._task(title=f"Call {i}", due_on=date.today().isoformat(), follower_emails=[]),
                        "created", actor="cubby", hold=True)
        self.assertEqual(self.sent, [])
        self._flush(30)
        self.assertEqual(self.sent, [])
        self._flush()
        self.assertEqual([(s["event_type"], s["recipient"]) for s in self.sent], [("batch", SAGAR)])

    def test_urgent_and_due_soon_never_wait(self):
        self._event(self._task(priority="urgent"), "assigned")
        self._event(self._task(due_on=date.today().isoformat()), "assigned")
        self.assertEqual(len(self.sent), 2)
        self.assertEqual(self._pending(), [])

    def test_window_zero_is_the_old_instant_behavior(self):
        task_notify.save_settings(self.db, {"batchWindowMinutes": 0}, "test")
        self._event(self._task(), "assigned")
        self.assertEqual(len(self.sent), 1)


class FlushTests(BatchCase):
    def test_the_ready_query_runs_on_postgres(self):
        """Postgres has no max(boolean). The query that picks whose batch is
        due aggregated the `urgent` column directly, passed on SQLite (0 / 1)
        and failed every minute on dev and prod, so no batch ever went out
        (found in the database logs, 11/20/2026)."""
        from sqlalchemy.dialects import postgresql
        seen = []

        class Spy:
            def query(self, *cols):
                seen.extend(cols)
                return self

            def filter(self, *a):
                return self

            def group_by(self, *a):
                return self

            def all(self):
                return []

        task_notify._ready_recipients(Spy(), 60, datetime.now(timezone.utc))
        sql = " ".join(str(c.compile(dialect=postgresql.dialect())) for c in seen)
        self.assertNotIn("max(task_email_queue.urgent)", sql)
        self.assertIn("CASE WHEN", sql)

    def test_nothing_goes_out_before_the_hour(self):
        self._event(self._task(), "assigned")
        self.assertEqual(self._flush(minutes_later=30), 0)
        self.assertEqual(self.sent, [])

    def test_five_assignments_become_one_email(self):
        for i in range(5):
            self._event(self._task(title=f"Task {i}"), "assigned")
        self.assertEqual(self._flush(), 1)
        self.assertEqual(len(self.sent), 1)
        mail = self.sent[0]
        self.assertEqual(mail["event_type"], "batch")
        self.assertEqual(mail["recipient"], SAGAR)
        self.assertIn("assigned you 5 tasks", mail["subject"])
        for i in range(5):
            self.assertIn(f"Task {i}", mail["html"])

    def test_a_batch_of_one_is_the_ordinary_email(self):
        self._event(self._task(), "assigned")
        self._flush()
        self.assertEqual([s["event_type"] for s in self.sent], ["assigned"])

    def test_the_hour_starts_at_the_first_event(self):
        """A steady trickle must not push the email back forever."""
        self._event(self._task(), "assigned")
        first = self.db.query(models.TaskEmailQueue).one()
        first.created_at = (datetime.now(timezone.utc) - timedelta(minutes=70)).isoformat()
        self.db.commit()
        self._event(self._task(title="Just now"), "assigned")
        self.assertEqual(self._flush(minutes_later=0), 1)
        self.assertIn("Just now", self.sent[0]["html"])   # the newer one rides along

    def test_a_second_flush_never_resends(self):
        self._event(self._task(), "assigned")
        self._flush()
        self._flush()
        self.assertEqual(len(self.sent), 1)

    def test_changes_to_one_task_collapse_to_one_entry(self):
        t = self._task(title="Pump")
        self._event(t, "assigned")
        self._event(t, "modified", update_kind="Due date changed")
        self._event(t, "modified", update_kind="Priority changed")
        self._event(self._task(title="Other"), "assigned")
        self._flush()
        html = self.sent[0]["html"]
        self.assertEqual(html.count(">Pump</a>"), 1)
        self.assertIn("Changed: Due date changed, Priority changed", html)


class RelevanceTests(BatchCase):
    def test_reassigned_away_is_dropped(self):
        t = self._task()
        self._event(t, "assigned")
        t.assignee_email, t.assignee_emails = OTHER, [OTHER]
        self.db.commit()
        self.assertEqual(self._flush(), 0)
        self.assertEqual(self.sent, [])
        self.assertEqual(self.db.query(models.TaskEmailQueue).one().drop_reason, "no longer assigned")

    def test_completed_before_sending_is_dropped(self):
        t = self._task()
        self._event(t, "assigned")
        t.completed, t.status = True, "completed"
        self.db.commit()
        self._flush()
        self.assertEqual(self.sent, [])

    def test_deleted_task_is_dropped_and_the_rest_still_sends(self):
        gone, kept = self._task(title="Gone"), self._task(title="Kept")
        self._event(gone, "assigned")
        self._event(kept, "assigned")
        self.db.delete(self.db.get(models.Task, gone.id))
        self.db.commit()
        self._flush()
        self.assertEqual([s["event_type"] for s in self.sent], ["assigned"])   # single, ordinary email
        reasons = {q.drop_reason for q in self.db.query(models.TaskEmailQueue).all()}
        self.assertIn("task deleted", reasons)


    def _dropped(self):
        return [q.drop_reason for q in self.db.query(models.TaskEmailQueue).filter_by(status="dropped")]

    def test_a_completion_undone_within_the_hour_is_dropped(self):
        t = self._task()
        t.completed = True
        self.db.commit()
        self._event(t, "completed", actor=OTHER)
        t.completed = False
        self.db.commit()
        self._flush()
        self.assertEqual(self.sent, [])
        self.assertEqual(set(self._dropped()), {"task was reopened"})

    def test_someone_who_left_within_the_hour_is_not_mailed(self):
        emp = models.NexusEmployee(id=gen_id(), first_name="S", work_email=SAGAR, status="active")
        self.db.add(emp)
        self.db.commit()
        self.addCleanup(lambda: (self.db.query(models.NexusEmployee).delete(), self.db.commit()))
        self._event(self._task(follower_emails=[]), "assigned")
        emp.status = "offboarded"
        self.db.commit()
        self._flush()
        self.assertEqual(self.sent, [])
        self.assertEqual(self._dropped(), ["no longer has access"])

    def test_a_thread_voice_who_lost_sight_of_the_task_is_not_mailed(self):
        self.db.add(models.NexusEmployee(id=gen_id(), first_name="O", work_email=OTHER, status="active"))
        self.db.commit()
        self.addCleanup(lambda: (self.db.query(models.NexusEmployee).delete(), self.db.commit()))
        t = self._task(follower_emails=[])
        self._event(t, "commented", actor=SAGAR, comment_body="<p>Private</p>", thread_participants=[OTHER])
        t.access_level = "restricted"
        self.db.commit()
        self._flush()
        self.assertEqual(self.sent, [])
        self.assertEqual(self._dropped(), ["cannot see the task"])


class AddedAssigneeTests(BatchCase):
    """One person joining a task is not news to the people already on it."""

    def _two(self):
        t = self._task()
        t.assignee_emails = [SAGAR, OTHER]
        self.db.commit()
        return t

    def test_only_the_person_added_is_mailed(self):
        self._event(self._two(), "assigned", new_assignees=[OTHER])
        self.assertEqual([q.recipient for q in self._pending()], [OTHER])

    def test_an_event_that_does_not_say_who_is_new_tells_every_assignee(self):
        self._event(self._two(), "assigned")
        self.assertEqual({q.recipient for q in self._pending()}, {SAGAR, OTHER})

    def test_an_edit_says_who_it_added(self):
        from fastapi import BackgroundTasks
        from routers.tasks import TaskUpdate, update_task
        for who in (SAGAR, OTHER):
            self.db.add(models.NexusEmployee(id=gen_id(), first_name=who[0], work_email=who, status="active"))
        self.db.commit()
        self.addCleanup(lambda: (self.db.query(models.NexusEmployee).delete(), self.db.commit()))
        bt = BackgroundTasks()
        update_task(self._task().id, TaskUpdate(assignee_emails=[SAGAR, OTHER]), bt,
                    user={"email": NEIL, "role": "owner", "level": 5}, db=self.db)
        [kw] = [b.kwargs for b in bt.tasks if len(b.args) > 1 and b.args[1] == "assigned"]
        self.assertEqual(kw["new_assignees"], [OTHER])


class InterruptedSendTests(BatchCase):
    """A deploy restarts the API while Graph is sending."""

    def setUp(self):
        super().setUp()
        task_notify._send_one = self._real_send
        self.calls = []

    def _interrupted(self, n):
        class Killed(BaseException):
            pass

        def die(**kw):
            raise Killed()

        for i in range(n):
            self._event(self._task(title=f"T{i}", follower_emails=[]), "assigned")
        now = datetime.now(timezone.utc)
        real = task_notify.graph_mail.send_mail
        self.addCleanup(setattr, task_notify.graph_mail, "send_mail", real)
        task_notify.graph_mail.send_mail = die
        with self.assertRaises(Killed):
            task_notify.flush_batches(self.db, now + timedelta(minutes=61))
        self.db.rollback()
        task_notify.graph_mail.send_mail = lambda **kw: (self.calls.append(kw["subject"]), {"messageId": "m"})[1]
        return now

    def test_the_retry_sends_it_once_and_the_queue_does_not_send_it_again(self):
        for n in (1, 3):
            with self.subTest(events=n):
                self.db.query(models.TaskEmailQueue).delete()
                self.db.query(models.TaskEmailLog).delete()
                self.db.commit()
                self.calls.clear()
                now = self._interrupted(n)
                self.db.query(models.TaskEmailLog).update({"updated_at": (now - timedelta(minutes=6)).isoformat()})
                self.db.commit()
                task_notify._retry_failed_once(self.db)
                for later in (75, 90, 105):
                    task_notify.flush_batches(self.db, now + timedelta(minutes=later))
                self.assertEqual(len(self.calls), 1)
                self.assertEqual({q.status for q in self.db.query(models.TaskEmailQueue)}, {"sent"})

    def test_a_claim_that_died_before_its_email_existed_is_sent(self):
        now = self._interrupted(2)
        self.db.query(models.TaskEmailLog).delete()
        self.db.commit()
        task_notify.flush_batches(self.db, now + timedelta(minutes=75))
        self.assertEqual(len(self.calls), 1)


class BulkTests(BatchCase):
    def test_a_bulk_assignment_is_one_email(self):
        tasks = [self._task(title=f"Bulk {i}") for i in range(4)]
        task_notify.queue_bulk_assignments(self.db, NEIL, {SAGAR: tasks})
        self.assertEqual(self.sent, [])
        self._flush()
        self.assertEqual(len(self.sent), 1)
        self.assertIn("assigned you 4 tasks", self.sent[0]["subject"])

    def test_an_urgent_task_in_a_bulk_assignment_sends_the_batch_now(self):
        tasks = [self._task(title="Normal"), self._task(title="Hot", priority="urgent")]
        task_notify.queue_bulk_assignments(self.db, NEIL, {SAGAR: tasks})
        self.assertEqual(self._flush(minutes_later=0), 1)

    def test_bulk_stays_silent_when_batching_is_off(self):
        task_notify.save_settings(self.db, {"batchWindowMinutes": 0}, "test")
        task_notify.queue_bulk_assignments(self.db, NEIL, {SAGAR: [self._task()]})
        self.assertEqual(self._pending(), [])

class OneTaskBatchTests(BatchCase):
    """A batch about one task (the 01/01/2027 review): a reply to it is a
    comment on that task. Several tasks: the reply has nowhere to go."""
    MAILBOX = "tasks@greensglobal.com"

    def setUp(self):
        super().setUp()
        task_notify._send_one = self._real_send
        task_notify.save_settings(self.db, {"inboundEnabled": True, "inboundMailbox": self.MAILBOX}, "t")
        self.mails = []
        real = task_notify.graph_mail.send_mail
        self.addCleanup(setattr, task_notify.graph_mail, "send_mail", real)
        task_notify.graph_mail.send_mail = lambda **kw: (self.mails.append(kw), {
            "messageId": "m", "conversationId": "conv", "internetMessageId": "<sent@x>"})[1]
        for m in (models.NexusEmployee, models.TaskInboundEmail, models.NexusNotification, models.TaskComment):
            self.db.query(m).delete()
        self.db.add(models.NexusEmployee(id=gen_id(), first_name="Sagar", work_email=SAGAR, status="active"))
        self.db.commit()
        self.addCleanup(lambda: (self.db.query(models.NexusEmployee).delete(), self.db.commit()))

    def _reply(self, **kw):
        import task_inbound
        return task_inbound.ingest_message(self.db, {"inboundEnabled": True, "inboundMailbox": self.MAILBOX}, {
            "id": gen_id(), "subject": "Re: [Greens Global] - Task Updates", "conversationId": "conv",
            "from": {"emailAddress": {"address": SAGAR}}, "internetMessageId": f"<{gen_id()}@x>",
            "toRecipients": [{"emailAddress": {"address": self.mails[-1]["reply_to"]}}],
            "internetMessageHeaders": [{"name": "In-Reply-To", "value": "<sent@x>"}],
            "body": {"content": "<div>It arrived.</div>"}, **kw})

    def test_a_reply_to_a_batch_about_one_task_lands_on_it(self):
        t = self._task()
        self._event(t, "commented", comment_body="<p>Did the part arrive?</p>")
        self._event(t, "commented", comment_body="<p>Need it Friday</p>")
        self._flush()
        self.assertEqual(self._reply(), "posted")
        self.assertEqual(self.db.query(models.TaskComment).one().task_id, t.id)
        # Still the one batch: its key is the one the stale-claim check reads.
        self.assertTrue(self.db.query(models.TaskEmailLog).one().idempotency_key.startswith(":batch:"))

    def test_a_reply_to_several_tasks_is_said_to_be_unposted_once(self):
        for i in range(2):
            self._event(self._task(title=f"Secret {i}"), "assigned")
        self._flush()
        self.assertEqual(self.mails[-1]["reply_to"], self.MAILBOX)
        self.assertEqual([self._reply(), self._reply()], ["rejected", "rejected"])
        [n] = self.db.query(models.NexusNotification).filter_by(recipient=SAGAR).all()
        self.assertEqual(n.title, "Your Email Reply Was Not Posted")
        self.assertNotIn("Secret", n.body)
        self.assertEqual(self.db.query(models.TaskComment).count(), 0)

    def test_an_import_names_no_one_task(self):
        t = self._task()
        task_notify._enqueue(self.db, recipient=SAGAR, role="assignee", task_id=t.id, event_type="created",
                             actor_email=NEIL, payload={"import_summary": "Neil imported 9 tasks into P"})
        self._flush()
        self.assertEqual(self.mails[-1]["reply_to"], self.MAILBOX)


class EventDayTests(BatchCase):
    """An email's Assigned / Completed day is the reader's own (the
    01/01/2027 review): the stored time is UTC."""
    EVENING = "2026-09-22T01:30:00+00:00"       # 6:30 PM on 09/21 in California, 7:00 AM on 09/22 in India

    def _zone(self, tz):
        self.db.add(models.NexusEmployee(id=gen_id(), first_name="S", work_email=SAGAR, status="active", time_zone=tz))
        self.db.commit()
        self.addCleanup(lambda: (self.db.query(models.NexusEmployee).delete(), self.db.commit()))

    def _day(self):
        import re
        return re.search(r"Assigned</td><td[^>]*>([^<]+)", self.sent[-1]["html"]).group(1)

    def _at_once(self):
        from unittest import mock

        class Evening(datetime):
            @classmethod
            def now(cls, tz=None):
                return datetime.fromisoformat(EventDayTests.EVENING).astimezone(tz)
        t = self._task(priority="urgent")
        with mock.patch.object(task_notify, "datetime", Evening):
            self._event(t, "assigned")

    def test_an_evening_in_california_is_that_day(self):
        self._zone("America/Los_Angeles")
        self._at_once()
        self.assertEqual(self._day(), "09/21/2026")

    def test_the_same_moment_in_india_is_the_next(self):
        self._zone("Asia/Kolkata")
        self._at_once()
        self.assertEqual(self._day(), "09/22/2026")

    def test_a_batch_of_one_says_when_it_happened_not_when_it_was_sent(self):
        self._zone("America/Los_Angeles")
        self._event(self._task(), "assigned")
        self.db.query(models.TaskEmailQueue).one().created_at = self.EVENING
        self.db.commit()
        self._flush()
        self.assertEqual(self._day(), "09/21/2026")


class CustomStatusBadgeTests(BatchCase):
    def _badge(self, color):
        import re
        self.db.query(models.TaskCustomStatus).delete()
        s = models.TaskCustomStatus(id=gen_id(), label="Waiting <On> Vendor", color=color, position=0, project_ids=[])
        self.db.add(s)
        self.db.commit()
        self.addCleanup(lambda: (self.db.query(models.TaskCustomStatus).delete(), self.db.commit()))
        for event, kw in (("assigned", {}), ("completed", {}), ("modified", {"update_kind": "Title changed"}),
                          ("mentioned", {"mentioned": [SAGAR], "comment_body": "<p>x</p>"})):
            self._event(self._task(priority="urgent", status=s.id), event, **kw)
        self.assertEqual(len([m for m in self.sent if m["recipient"] == SAGAR]), 4)
        for m in self.sent:
            self.assertNotIn(s.id[:8], m["html"].lower())
            self.assertIn("Waiting &lt;On&gt; Vendor", m["html"])
        return re.search(r"border-radius:999px;background:([^;]+);color:([^;]+);", self.sent[0]["html"]).groups()

    def test_the_badge_has_the_name_and_color_people_gave_it(self):
        self.assertEqual(self._badge("#7C3AED"), ("#7c3aed1a", "#7c3aed"))

    def test_a_color_that_is_not_one_reads_as_gray(self):
        self.assertEqual(self._badge("red' onclick='x"), ("#6b72801a", "#6b7280"))


class BulkCompletionTests(BatchCase):
    """Neil, 01/01/2027: completing tasks in bulk sends ONE grouped email per
    person - nobody was told before."""
    def _complete(self, tasks, by=SAGAR):
        from routers import tasks as T
        T.bulk_update(T.BulkUpdate(ids=[t.id for t in tasks], patch={"completed": True}),
                      user={"email": by, "level": 3}, db=self.db)
        self.db.expire_all()

    def test_one_email_for_the_lot_and_none_for_who_did_it(self):
        self._complete([self._task(title=f"Done {i}", follower_emails=[NEIL, SAGAR]) for i in range(3)])
        self.assertEqual(self.sent, [])                                  # it waits with the rest of the hour
        self.assertEqual({(q.recipient, q.event_type) for q in self._pending()}, {(NEIL, "completed")})
        self._flush()
        self.assertEqual([s["recipient"] for s in self.sent], [NEIL])
        for i in range(3):
            self.assertIn(f"Done {i}", self.sent[0]["html"])

    def test_only_the_tasks_this_batch_finished(self):
        was = self._task(title="Already done")
        was.completed, was.status = True, "completed"
        self.db.commit()
        self._complete([was, self._task(title="New")])
        self.assertEqual(len(self._pending()), 1)

    def test_settings_and_mutes_are_kept(self):
        import task_notify_prefs
        quiet, heard = self._task(title="Muted"), self._task(title="Heard")
        task_notify_prefs.mute_task(self.db, NEIL, quiet.id)
        self._complete([quiet, heard])
        self.assertEqual([q.task_id for q in self._pending()], [heard.id])
        self.db.query(models.TaskEmailQueue).delete()
        task_notify.save_settings(self.db, {"enabledEvents": {"completed": False}}, "test")
        self._complete([self._task(title="Off")])
        self.assertEqual(self._pending(), [])

    def test_a_cubby_task_stays_with_the_briefing(self):
        t = self._task(title="From Cubby", assignee=OTHER, follower_emails=[NEIL], cubby_task_id="c-1")
        t.created_by = "cubby@nexus"
        self.db.commit()
        self._complete([t])
        self.assertEqual([q.recipient for q in self._pending() if q.recipient == NEIL], [])

    def test_batching_off_still_sends_one_each(self):
        task_notify.save_settings(self.db, {"batchWindowMinutes": 0}, "test")
        self._complete([self._task(title=f"Done {i}") for i in range(3)])
        self.assertEqual([s["recipient"] for s in self.sent], [NEIL])


if __name__ == "__main__":
    unittest.main()
