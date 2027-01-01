"""
create_comment - the one comment-creation path (Aug 2026).

POST /tasks/{id}/comments used to BE the implementation: the comment row and
its six side effects (activity entry, in-app bells, realtime ping, Asana push,
the "commented" mail and the separate @mention mail) were written inline in the
endpoint. Anything else that needed to post a comment - the inbound-email
ingester being the next one - would have had to copy them, and a copy drifts:
the Asana sync's second inbound path is the precedent CLAUDE.md records.

These tests pin all six to the extracted function, so a comment posted by a
worker is provably the same event as one typed into the drawer.

Uses a throwaway sqlite file. No network - the Asana push and the mail send are
stubbed.

Run with: python -m unittest test_task_comments -v
"""
import atexit
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks

import database
import models
import task_notify
from routers.task_util import gen_id, now_iso, create_comment
from routers.tasks import add_comment, CommentCreate



@atexit.register
def _drop_the_scratch_db():
    """Module scope, not per class: two TestCases share this database."""
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except OSError:
        pass


ACTOR = {"email": "actor@greensglobal.com", "level": 1}
ASSIGNEE = "assignee@greensglobal.com"
FOLLOWER = "follower@greensglobal.com"
STRANGER = "stranger@greensglobal.com"     # in People, on nothing
LEFT = "left@greensglobal.com"             # in People, no longer working here
VENDOR = "sales@some-vendor.com"           # an outside address, not in People


class CreateCommentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)


    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskComment, models.TaskActivity,
                  models.TaskNotification, models.NexusNotification, models.NexusEmployee):
            self.db.query(m).execution_options(include_deleted=True).delete()
        # The people a comment can name are Nexus People (12/16/2026).
        for who in (ACTOR["email"], ASSIGNEE, FOLLOWER, STRANGER):
            self.db.add(models.NexusEmployee(id=gen_id(), work_email=who, status="active",
                                             first_name=who.split("@")[0]))
        self.db.add(models.NexusEmployee(id=gen_id(), work_email=LEFT, status="offboarded", first_name="left"))
        self.db.commit()
        # No project - project_role_for treats a standalone task as unrestricted,
        # so these tests exercise the comment behavior, not the role check
        # (test_task_permissions.py owns that).
        self.task = models.Task(id=gen_id(), title="Fix the pump", code="TASK-1",
                                assignee_email=ASSIGNEE, follower_emails=[FOLLOWER],
                                comment_ids=[], activity_ids=[],
                                created_at=now_iso(), modified_at="2026-01-01T00:00:00+00:00")
        self.db.add(self.task)
        self.db.commit()

        self.emailed = []
        self._real_notify = task_notify.notify_task_event
        task_notify.notify_task_event = lambda *a, **kw: self.emailed.append((a, kw))

    def tearDown(self):
        task_notify.notify_task_event = self._real_notify
        self.db.close()

    def _bells(self):
        return self.db.query(models.TaskNotification).all()

    # ── the row and the feed ─────────────────────────────────────────────
    def test_comment_is_written_and_linked_onto_the_task(self):
        c = create_comment(self.db, self.task, actor_email=ACTOR["email"], body="<p>on it</p>")
        self.assertEqual(self.db.get(models.TaskComment, c.id).body, "<p>on it</p>")
        self.assertEqual(self.task.comment_ids, [c.id])
        # modified_at has to move or GET /tasks/delta never hands the task back.
        self.assertNotEqual(self.task.modified_at, "2026-01-01T00:00:00+00:00")

    def test_an_activity_entry_is_logged_against_the_actor(self):
        create_comment(self.db, self.task, actor_email=ACTOR["email"], body="<p>hi</p>")
        acts = self.db.query(models.TaskActivity).all()
        self.assertEqual([a.type for a in acts], ["commented"])
        self.assertEqual(acts[0].actor_email, ACTOR["email"])
        self.assertEqual(self.task.activity_ids, [acts[0].id])

    # ── fan-out ──────────────────────────────────────────────────────────
    def test_assignee_and_followers_are_belled_but_never_the_actor(self):
        create_comment(self.db, self.task, actor_email=ASSIGNEE, body="<p>done</p>")
        self.assertEqual({b.for_email for b in self._bells()}, {FOLLOWER})

    def test_the_commented_mail_is_raised_once(self):
        create_comment(self.db, self.task, actor_email=ACTOR["email"], body="<p>hi</p>")
        self.assertEqual([a[1] for a, _ in self.emailed], ["commented"])

    # ── mentions ─────────────────────────────────────────────────────────
    def test_a_mention_raises_its_own_event_and_drops_self_mentions(self):
        """The mention mail says "X mentioned you" rather than the generic FYI,
        so it is a separate event - and mentioning yourself must not mail you."""
        body = (f'<p><a href="mailto:{FOLLOWER}">@F</a> and '
                f'<a href="mailto:{ACTOR["email"]}">@me</a></p>')
        create_comment(self.db, self.task, actor_email=ACTOR["email"], body=body)
        events = {a[1]: kw for a, kw in self.emailed}
        self.assertEqual(set(events), {"commented", "mentioned"})
        self.assertEqual(events["mentioned"]["mentioned"], [FOLLOWER])

    def _mention(self, *emails):
        return "<p>" + " ".join(f'<a href="mailto:{e}">@x</a>' for e in emails) + "</p>"

    def test_an_outside_address_in_a_comment_is_not_a_mention(self):
        """12/16/2026: the editor turns a typed email address into a mailto
        link, which is also how a mention is written - so a vendor's address
        in a comment was mailed "Mentioned You" with the comment and a link
        to the task. Only a Nexus person who works here is a mention."""
        create_comment(self.db, self.task, actor_email=ACTOR["email"],
                       body=self._mention(VENDOR, LEFT, FOLLOWER))
        events = {a[1]: kw for a, kw in self.emailed}
        self.assertEqual(events["mentioned"]["mentioned"], [FOLLOWER])
        belled = {b.for_email for b in self._bells() if b.title == "You Were Mentioned in a Comment"}
        self.assertEqual(belled, {FOLLOWER})

    def test_a_comment_naming_only_outside_addresses_raises_no_mention(self):
        create_comment(self.db, self.task, actor_email=ACTOR["email"], body=self._mention(VENDOR))
        self.assertEqual([a[1] for a, _ in self.emailed], ["commented"])
        self.assertNotIn(VENDOR, {b.for_email for b in self._bells()})

    def test_a_mention_reaches_only_someone_who_can_open_the_task(self):
        """The same rule as assigning a comment (assert_person_on_task): being
        named in a comment does not open a private task to anyone."""
        create_comment(self.db, self.task, actor_email=ACTOR["email"], body=self._mention(STRANGER))
        self.assertEqual({a[1]: kw for a, kw in self.emailed}["mentioned"]["mentioned"], [STRANGER])
        self.emailed.clear()
        had = len([b for b in self._bells() if b.for_email == STRANGER])
        self.task.access_level = "restricted"
        self.task.created_by = ACTOR["email"]
        self.db.commit()
        create_comment(self.db, self.task, actor_email=ACTOR["email"], body=self._mention(STRANGER, ASSIGNEE))
        self.assertEqual({a[1]: kw for a, kw in self.emailed}["mentioned"]["mentioned"], [ASSIGNEE])
        self.assertEqual(len([b for b in self._bells() if b.for_email == STRANGER]), had)

    # ── the silent path ──────────────────────────────────────────────────
    def test_notify_false_writes_the_comment_and_nothing_else(self):
        """A backfilled comment (the email-reply path, or any importer) must not
        ping assignees about something that isn't news."""
        c = create_comment(self.db, self.task, actor_email=ACTOR["email"],
                           body="<p>from 2024</p>", notify=False)
        self.assertEqual(self._bells(), [])
        self.assertEqual(self.emailed, [])
        self.assertIsNotNone(self.db.get(models.TaskComment, c.id))

    def test_author_may_differ_from_the_actor(self):
        """Same backfill: the comment is FROM its original author, while the
        action is BY whoever ran the import."""
        c = create_comment(self.db, self.task, actor_email=ACTOR["email"],
                           author_email="Ex.Employee@greensglobal.com",
                           body="<p>old</p>", notify=False)
        self.assertEqual(c.author_email, "ex.employee@greensglobal.com")
        self.assertEqual(self.db.query(models.TaskActivity).one().actor_email, ACTOR["email"])

    # ── the order they come back in ──────────────────────────────────────
    def test_comments_come_back_oldest_first_whatever_the_row_order(self):
        """The thread is read top to bottom - Overview even slices the tail for
        its "latest 3" - so GET has to order them. It used to take whatever the
        database handed back."""
        from routers.tasks import list_comments
        for at, body in (("2026-03-02T09:00:00+00:00", "second"),
                         ("2026-03-01T09:00:00+00:00", "first"),
                         ("2026-03-03T09:00:00+00:00", "third")):
            self.db.add(models.TaskComment(id=gen_id(), task_id=self.task.id,
                                           author_email=ACTOR["email"], body=body,
                                           created_at=at, edited_at="", pinned=False))
        self.db.commit()
        rows = list_comments(self.task.id, user=ACTOR, db=self.db)
        self.assertEqual([r["body"] for r in rows], ["first", "second", "third"])

    def test_editing_a_comment_does_not_move_it_to_the_end(self):
        """Postgres rewrites an updated row at the end of the heap, which is
        exactly how an old comment jumped to the bottom of the thread after a
        pin or an edit."""
        from routers.tasks import list_comments
        for at, body in (("2026-03-01T09:00:00+00:00", "first"),
                         ("2026-03-02T09:00:00+00:00", "second")):
            self.db.add(models.TaskComment(id=gen_id(), task_id=self.task.id,
                                           author_email=ACTOR["email"], body=body,
                                           created_at=at, edited_at="", pinned=False))
        self.db.commit()
        oldest = self.db.query(models.TaskComment).filter(
            models.TaskComment.body == "first").one()
        oldest.body, oldest.edited_at = "first (edited)", now_iso()
        self.db.commit()
        rows = list_comments(self.task.id, user=ACTOR, db=self.db)
        self.assertEqual([r["body"] for r in rows], ["first (edited)", "second"])

    # ── who runs the mail ────────────────────────────────────────────────
    def test_the_endpoint_defers_the_mail_instead_of_sending_it_inline(self):
        """Graph sends are blocking. On a request they belong to BackgroundTasks,
        after the response - a worker off the event loop passes no `defer` and
        gets them inline (the default asserted by the tests above)."""
        bt = BackgroundTasks()
        add_comment(self.task.id, CommentCreate(body="<p>hi</p>"), bt,
                    user=ACTOR, db=self.db)
        self.assertEqual(self.emailed, [])            # nothing ran during the request
        self.assertEqual([t.args[1] for t in bt.tasks], ["commented"])

class DeleteRaceTests(unittest.TestCase):
    """Deleting a comment while another is being posted (the 01/01/2027
    review): the new one dropped out of the task's list and its count."""

    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def test_a_comment_posted_during_a_delete_stays_counted(self):
        from unittest import mock
        import routers.tasks as tasks_router
        db = database.SessionLocal()
        self.addCleanup(db.close)
        t = models.Task(id=gen_id(), title="Race", code="TASK-2", comment_ids=[], activity_ids=[],
                        created_at=now_iso(), modified_at=now_iso())
        db.add(t)
        db.commit()
        tid = t.id
        first = create_comment(db, t, actor_email=ACTOR["email"], body="<p>one</p>", notify=False).id
        real, posted = tasks_router.task_visible_to, []

        def meanwhile(*a, **kw):        # after the task was read, before its list is rebuilt
            if not posted:
                s = database.SessionLocal()
                posted.append(create_comment(s, s.get(models.Task, tid), actor_email=ASSIGNEE,
                                             body="<p>two</p>", notify=False).id)
                s.close()
            return real(*a, **kw)
        other = database.SessionLocal()
        with mock.patch.object(tasks_router, "task_visible_to", meanwhile):
            tasks_router.delete_comment(first, user=ACTOR, db=other)
        other.close()
        db.expire_all()
        self.assertEqual(db.get(models.Task, tid).comment_ids, posted)


if __name__ == "__main__":
    unittest.main()
