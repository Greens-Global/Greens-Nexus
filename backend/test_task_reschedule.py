"""
Dependency-aware rescheduling (task_schedule.py, Oct 2026): moving a blocker
later pushes what waits on it just far enough, down the chain, keeping each
task's duration; moving it earlier pulls nothing; a dependent the actor may
not edit is reported, not moved.

Uses a throwaway sqlite file. No network - the mail send is stubbed.

Run with: python -m unittest test_task_reschedule -v
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks, HTTPException  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
import task_notify  # noqa: E402
from task_schedule import required_shift  # noqa: E402
from routers.task_util import gen_id, now_iso  # noqa: E402
from routers.tasks import reschedule_task, RescheduleBody  # noqa: E402

MANAGER = {"email": "boss@greensglobal.com", "level": 3}
PLANNER = {"email": "planner@greensglobal.com", "level": 1}


def _task(**kw):
    base = dict(id=gen_id(), code="T", title=kw.pop("title", "t"), status="not_started", completed=False,
                assignee_email="", assignee_emails=[], follower_emails=[], blocked_by_ids=[], blocking_ids=[],
                dependency_types={}, comment_ids=[], activity_ids=[], due_history=[],
                created_at=now_iso(), modified_at=now_iso(), created_by=MANAGER["email"])
    base.update(kw)
    return models.Task(**base)


def tearDownModule():
    database.engine.dispose()
    os.remove(_tmp_db.name)


class RequiredShiftTests(unittest.TestCase):
    """Pure function."""

    def test_each_type(self):
        b = _task(start_on="2026-10-05", due_on="2026-10-10")
        self.assertEqual(required_shift(b, _task(start_on="2026-10-08", due_on="2026-10-12"), "FS"), 2)
        self.assertEqual(required_shift(b, _task(start_on="2026-10-10", due_on="2026-10-12"), "FS"), 0, "starting the day the blocker is due is allowed")
        self.assertEqual(required_shift(b, _task(start_on="2026-10-03", due_on="2026-10-12"), "SS"), 2)
        self.assertEqual(required_shift(b, _task(start_on="2026-10-01", due_on="2026-10-08"), "FF"), 2)
        self.assertEqual(required_shift(b, _task(start_on="2026-10-01", due_on="2026-10-03"), "SF"), 2)

    def test_no_dates_means_no_shift(self):
        b = _task(start_on="2026-10-05", due_on="2026-10-10")
        self.assertEqual(required_shift(b, _task(), "FS"), 0)
        self.assertEqual(required_shift(_task(), _task(due_on="2026-10-01"), "FS"), 0)

    def test_a_due_only_dependent_uses_its_due_as_start(self):
        b = _task(start_on="2026-10-05", due_on="2026-10-10")
        self.assertEqual(required_shift(b, _task(due_on="2026-10-07"), "FS"), 3)


class RescheduleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        cls._real_notify = task_notify.notify_task_event
        task_notify.notify_task_event = lambda *a, **kw: None

    @classmethod
    def tearDownClass(cls):
        task_notify.notify_task_event = cls._real_notify

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskActivity, models.TaskProject, models.TaskNotification):
            self.db.query(m).delete()
        self.db.commit()
        self.bg = BackgroundTasks()

    def tearDown(self):
        self.db.close()

    def _chain(self, *specs):
        """specs: (title, start, due, dep_type_from_previous or None). Links each to the one before."""
        rows = []
        for title, start, due, dep in specs:
            t = _task(title=title, start_on=start, due_on=due)
            if rows:
                prev = rows[-1]
                t.blocked_by_ids = [prev.id]
                t.dependency_types = {prev.id: dep or "FS"}
                prev.blocking_ids = list(prev.blocking_ids or []) + [t.id]
            self.db.add(t)
            rows.append(t)
        self.db.commit()
        return rows

    def _fresh(self, t):
        self.db.expire_all()
        return self.db.query(models.Task).filter(models.Task.id == t.id).first()

    def test_moving_a_blocker_later_pushes_the_chain_keeping_durations(self):
        a, b, c = self._chain(("A", "2026-10-01", "2026-10-03", None),
                              ("B", "2026-10-03", "2026-10-06", "FS"),     # 4-day bar starting the day A is due
                              ("C", "2026-10-08", "2026-10-09", "FS"))     # 2 days of slack after B
        out = reschedule_task(a.id, RescheduleBody(start_on="2026-10-03", due_on="2026-10-05"), self.bg, user=MANAGER, db=self.db)
        self.assertEqual(out["task"]["dueOn"], "2026-10-05")
        self.assertEqual([m["title"] for m in out["moved"]], ["B"], "C had slack: B's new due 10/08 still lets C start 10/08")
        b2, c2 = self._fresh(b), self._fresh(c)
        self.assertEqual((b2.start_on, b2.due_on), ("2026-10-05", "2026-10-08"))
        self.assertEqual((c2.start_on, c2.due_on), ("2026-10-08", "2026-10-09"))
        self.assertEqual(b2.due_history[-1]["source"], "cascade")
        self.assertIn("Moved with", b2.due_history[-1]["note"])

    def test_the_push_carries_on_down_the_chain(self):
        a, b, c = self._chain(("A", "2026-10-01", "2026-10-03", None),
                              ("B", "2026-10-03", "2026-10-04", "FS"),
                              ("C", "2026-10-04", "2026-10-05", "FS"))
        out = reschedule_task(a.id, RescheduleBody(due_on="2026-10-10"), self.bg, user=MANAGER, db=self.db)
        self.assertEqual(sorted(m["title"] for m in out["moved"]), ["B", "C"])
        self.assertEqual((self._fresh(b).start_on, self._fresh(b).due_on), ("2026-10-10", "2026-10-11"))
        self.assertEqual((self._fresh(c).start_on, self._fresh(c).due_on), ("2026-10-11", "2026-10-12"))

    def test_moving_earlier_pulls_nothing(self):
        a, b = self._chain(("A", "2026-10-05", "2026-10-10", None), ("B", "2026-10-12", "2026-10-14", "FS"))
        out = reschedule_task(a.id, RescheduleBody(start_on="2026-10-01", due_on="2026-10-03"), self.bg, user=MANAGER, db=self.db)
        self.assertEqual(out["moved"], [])
        self.assertEqual((self._fresh(b).start_on, self._fresh(b).due_on), ("2026-10-12", "2026-10-14"))

    def test_start_to_start_and_finish_to_finish(self):
        a, b = self._chain(("A", "2026-10-01", "2026-10-05", None), ("B", "2026-10-01", "2026-10-20", "SS"))
        reschedule_task(a.id, RescheduleBody(start_on="2026-10-04", due_on="2026-10-08"), self.bg, user=MANAGER, db=self.db)
        self.assertEqual((self._fresh(b).start_on, self._fresh(b).due_on), ("2026-10-04", "2026-10-23"))
        c, d = self._chain(("C", "2026-10-01", "2026-10-05", None), ("D", "2026-09-20", "2026-10-05", "FF"))
        reschedule_task(c.id, RescheduleBody(due_on="2026-10-09"), self.bg, user=MANAGER, db=self.db)
        self.assertEqual((self._fresh(d).start_on, self._fresh(d).due_on), ("2026-09-24", "2026-10-09"))

    def test_a_completed_or_undated_dependent_is_left_alone(self):
        a, b = self._chain(("A", "2026-10-01", "2026-10-03", None), ("B", "2026-10-03", "2026-10-04", "FS"))
        b.completed = True
        c = _task(title="C", blocked_by_ids=[a.id], dependency_types={a.id: "FS"})
        a.blocking_ids = list(a.blocking_ids) + [c.id]
        self.db.add(c)
        self.db.commit()
        out = reschedule_task(a.id, RescheduleBody(due_on="2026-10-10"), self.bg, user=MANAGER, db=self.db)
        self.assertEqual(out["moved"], [])

    def test_cascade_off_moves_only_the_task(self):
        a, b = self._chain(("A", "2026-10-01", "2026-10-03", None), ("B", "2026-10-03", "2026-10-04", "FS"))
        out = reschedule_task(a.id, RescheduleBody(due_on="2026-10-10", cascade=False), self.bg, user=MANAGER, db=self.db)
        self.assertEqual(out["moved"], [])
        self.assertEqual(self._fresh(b).start_on, "2026-10-03")

    def test_a_dependent_the_actor_cannot_edit_is_reported_not_moved(self):
        locked = models.TaskProject(id=gen_id(), name="Locked", access_level="restricted", owner_email=MANAGER["email"],
                                    member_emails=[], member_roles={}, created_at=now_iso(), modified_at=now_iso())
        self.db.add(locked)
        a, b = self._chain(("A", "2026-10-01", "2026-10-03", None), ("B", "2026-10-03", "2026-10-04", "FS"))
        a.assignee_emails, a.assignee_email = [PLANNER["email"]], PLANNER["email"]   # the planner may edit their own task
        b.project_id, b.access_level = locked.id, "restricted"
        self.db.commit()
        out = reschedule_task(a.id, RescheduleBody(due_on="2026-10-10"), self.bg, user=PLANNER, db=self.db)
        self.assertEqual(out["moved"], [])
        self.assertEqual([s["title"] for s in out["skipped"]], ["B"])
        self.assertEqual(self._fresh(b).start_on, "2026-10-03")

    def test_a_dependent_in_another_company_is_reported_not_moved(self):
        import auth
        a, b = self._chain(("A", "2026-10-01", "2026-10-03", None), ("B", "2026-10-03", "2026-10-04", "FS"))
        a.company_id, b.company_id = "co-a", "co-b"
        self.db.commit()
        real = auth.company_scope
        auth.company_scope = lambda user, db: {"co-a"}   # walls armed, the manager is in co-a only
        try:
            out = reschedule_task(a.id, RescheduleBody(due_on="2026-10-10"), self.bg, user=MANAGER, db=self.db)
        finally:
            auth.company_scope = real
        self.assertEqual(out["moved"], [])
        self.assertEqual([s["title"] for s in out["skipped"]], ["B"])
        self.assertEqual(self._fresh(b).start_on, "2026-10-03")

    def test_a_task_two_blockers_push_gets_one_history_line(self):
        # A blocks B and C; B blocks C. C is relaxed against A, then again
        # against B - one drag, one line, one extension counted.
        a, b = self._chain(("A", "2026-10-01", "2026-10-03", None), ("B", "2026-10-03", "2026-10-05", "FS"))
        c = _task(title="C", start_on="2026-10-05", due_on="2026-10-06",
                  blocked_by_ids=[a.id, b.id], dependency_types={a.id: "FS", b.id: "FS"})
        a.blocking_ids = list(a.blocking_ids) + [c.id]
        b.blocking_ids = [c.id]
        self.db.add(c)
        self.db.commit()
        out = reschedule_task(a.id, RescheduleBody(due_on="2026-10-10"), self.bg, user=MANAGER, db=self.db)
        self.assertEqual(sorted(m["title"] for m in out["moved"]), ["B", "C"])
        c2 = self._fresh(c)
        self.assertEqual((c2.start_on, c2.due_on), ("2026-10-12", "2026-10-13"))
        lines = [h for h in (c2.due_history or []) if h.get("source") == "cascade"]
        self.assertEqual(len(lines), 1, lines)
        self.assertEqual((lines[0]["from"], lines[0]["to"]), ("2026-10-06", "2026-10-13"))

    def test_a_dependency_loop_answers_without_moving_anything_but_the_task(self):
        a, b, c = self._chain(("A", "2026-10-01", "2026-10-03", None),
                              ("B", "2026-10-03", "2026-10-04", "FS"),
                              ("C", "2026-10-04", "2026-10-05", "FS"))
        # Legacy data: C also blocks B.
        c.blocking_ids = [b.id]
        b.blocked_by_ids = [a.id, c.id]
        b.dependency_types = {a.id: "FS", c.id: "FS"}
        self.db.commit()
        out = reschedule_task(a.id, RescheduleBody(due_on="2026-10-10"), self.bg, user=MANAGER, db=self.db)
        self.assertEqual(out["task"]["dueOn"], "2026-10-10", "the task's own move saved")
        self.assertEqual(out["moved"], [])
        self.assertIn("loop", out["cascadeError"])
        self.assertEqual(self._fresh(b).due_on, "2026-10-04", "nothing downstream was written")
        self.assertEqual(self._fresh(c).due_on, "2026-10-05")

    def test_nothing_to_move_is_refused(self):
        (a,) = self._chain(("A", "2026-10-01", "2026-10-03", None))
        with self.assertRaises(HTTPException):
            reschedule_task(a.id, RescheduleBody(), self.bg, user=MANAGER, db=self.db)


class ApprovalAndThePushTests(unittest.TestCase):
    """01/01/2027, the Tasks review: a drag and the approval of an extension."""
    setUpClass = classmethod(RescheduleTests.setUpClass.__func__)
    tearDownClass = classmethod(lambda cls: setattr(task_notify, "notify_task_event", cls._real_notify))
    setUp, tearDown, _chain, _fresh = (RescheduleTests.setUp, RescheduleTests.tearDown, RescheduleTests._chain,
                                       RescheduleTests._fresh)

    def _held_chain(self):
        a, b = self._chain(("A", "2026-10-05", "2026-10-10", None), ("B", "2026-10-08", "2026-10-12", "FS"))
        for t in (a, b):
            t.assignee_emails, t.assignee_email = [PLANNER["email"]], PLANNER["email"]
            t.due_agreement = "accepted"
        a.due_extension_count = 2
        self.db.commit()
        return a, b

    def _answer(self, t, accept):
        from routers.tasks import respond_due, DueAnswer
        return respond_due(DueAnswer(accept=accept), t.id, user=MANAGER, db=self.db)

    def test_a_held_drag_pushes_when_it_is_approved_and_not_before(self):
        a, b = self._held_chain()
        out = reschedule_task(a.id, RescheduleBody(start_on="2026-10-15", due_on="2026-10-20"), self.bg, user=PLANNER, db=self.db)
        self.assertEqual((out["moved"], self._fresh(a).due_agreement), ([], "extension_requested"))
        self.assertEqual((self._fresh(b).start_on, self._fresh(b).due_extension_count or 0), ("2026-10-08", 0))
        self._answer(a, True)
        self.assertEqual(self._fresh(a).due_on, "2026-10-20")
        self.assertEqual((self._fresh(b).start_on, self._fresh(b).due_on), ("2026-10-20", "2026-10-24"))

    def test_a_declined_drag_or_one_without_the_push_moves_nothing(self):
        a, b = self._held_chain()
        reschedule_task(a.id, RescheduleBody(due_on="2026-10-20"), self.bg, user=PLANNER, db=self.db)
        self._answer(a, False)
        self.assertEqual(self._fresh(b).start_on, "2026-10-08")
        reschedule_task(a.id, RescheduleBody(due_on="2026-10-20", cascade=False), self.bg, user=PLANNER, db=self.db)
        self._answer(a, True)
        self.assertEqual((self._fresh(a).due_on, self._fresh(b).start_on), ("2026-10-20", "2026-10-08"))

    def test_the_push_after_an_approval_moves_only_what_the_asker_may_edit(self):
        a, b = self._held_chain()
        b.access_level, b.assignee_emails, b.assignee_email = "restricted", [], ""
        self.db.commit()
        reschedule_task(a.id, RescheduleBody(due_on="2026-10-20"), self.bg, user=PLANNER, db=self.db)
        self._answer(a, True)
        self.assertEqual((self._fresh(a).due_on, self._fresh(b).start_on), ("2026-10-20", "2026-10-08"))

    def test_a_push_keeps_a_waiting_request_until_it_passes_it(self):
        for push, kept in (("2026-10-11", True), ("2026-10-30", False)):
            a, b = self._chain(("A", "2026-10-05", "2026-10-10", None), ("B", "2026-10-10", "2026-10-12", "FS"))
            b.assignee_emails, b.assignee_email = [PLANNER["email"]], PLANNER["email"]
            b.due_agreement = "extension_requested"
            b.due_proposal = {"dueOn": "2026-10-20", "by": PLANNER["email"], "at": now_iso(), "kind": "extension",
                              "number": 3, "approvers": [MANAGER["email"]]}
            self.db.commit()
            reschedule_task(a.id, RescheduleBody(due_on=push), self.bg, user=MANAGER, db=self.db)
            b2 = self._fresh(b)
            self.assertEqual(b2.start_on, push)
            self.assertEqual((b2.due_agreement == "extension_requested", bool(b2.due_proposal)), (kept, kept))
            told = (self.db.query(models.TaskNotification)
                    .filter_by(task_id=b.id, kind="task_due_answered", for_email=PLANNER["email"]).count())
            self.assertEqual(told, 0 if kept else 1)

    def test_a_push_never_stops_a_series(self):
        rule = {"freq": "weekly", "daysOfWeek": [1], "seriesId": "s-1"}
        a, b = self._chain(("A", "2026-10-01", "2026-10-05", None), ("B", "", "2026-10-05", "FS"))
        nxt = _task(title="B", due_on="2026-10-12", recurrence=dict(rule))
        b.recurrence = {**rule, "nextOccurrenceId": nxt.id, "closedAsMissed": now_iso()}
        self.db.add(nxt)
        self.db.commit()
        out = reschedule_task(a.id, RescheduleBody(due_on="2026-10-20"), self.bg, user=MANAGER, db=self.db)
        self.assertEqual((out["moved"], [s["title"] for s in out["skipped"]]), ([], ["B"]))
        self.assertEqual(self._fresh(b).due_on, "2026-10-05")

    def test_a_pushed_checklist_step_takes_the_date(self):
        from unittest import mock
        import hr_checklists
        a, b = self._chain(("A", "2026-10-01", "2026-10-03", None), ("B", "2026-10-03", "2026-10-04", "FS"))
        with mock.patch.object(hr_checklists, "task_due_changed") as told:
            reschedule_task(a.id, RescheduleBody(due_on="2026-10-10"), self.bg, user=MANAGER, db=self.db)
        self.assertIn(b.id, [c.args[1].id for c in told.call_args_list])


if __name__ == "__main__":
    unittest.main()
