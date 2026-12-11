"""GET /tasks/handoffs/recent - Tasks > Recently Assigned (Neil, 12/11/2026).

The tasks I handed to someone else lately: tasks I made with someone else on
them and assignee changes I made that added someone else - never a recurring
task's next occurrence, never my own assignment, never someone else's handoff
- one row a task, with whether a person I handed it to has done anything
with it since.

Run with: python -m pytest test_task_handoffs.py
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import HTTPException
from fastapi.routing import APIRoute

import database
import main  # noqa: F401  the app, so the route's registration is checked
import models
from routers import task_handoffs as H
from routers.task_util import gen_id


def _assert_isolated():
    actual = database.engine.url.database or ""
    if os.path.normcase(os.path.abspath(actual)) != os.path.normcase(os.path.abspath(_tmp_db.name)):
        raise RuntimeError(
            f"{__name__} deletes rows and is pointed at {actual!r}, not its own "
            f"temp database. Run it on its own: python -m pytest {__name__}.py"
        )


_assert_isolated()

ME = "neil@greensglobal.com"
BEN = "ben@greensglobal.com"
ANA = "ana@greensglobal.com"
CAL = "cal@greensglobal.com"


def _ago(hours: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()


class HandoffTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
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
        for m in (models.TaskActivity, models.Task):
            self.db.query(m).execution_options(include_deleted=True).delete()
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _task(self, code, by=ME, at=None, made=True, detail="", **kw):
        at = at or _ago(1)
        t = models.Task(id=gen_id(), code=code, title=f"{code} title", created_at=at,
                        modified_at=at, created_by=by, **kw)
        self.db.add(t)
        if made:
            self._act(t, by, "created", at=at, detail=detail)
        return t

    def _act(self, t, actor, type="commented", at=None, detail="", change=None):
        self.db.add(models.TaskActivity(id=gen_id(), entity_kind="task", entity_id=t.id,
                                        entity_code=t.code, entity_title=t.title, type=type,
                                        actor_email=actor, at=at or _ago(0.5), detail=detail,
                                        field_change=change))

    def _assign(self, t, actor, frm, to, at):
        self._act(t, actor, "assignee_changed", at=at, detail="reassigned this task",
                  change={"field": "assigneeIds", "label": "Assignee", "from": frm, "to": to})

    def _recent(self, hours=72):
        return H.recent(self.db, ME, _ago(hours))

    def test_the_route_is_on_the_app_and_nothing_shadows_it(self):
        hits = [r for r in main.app.routes if isinstance(r, APIRoute) and "GET" in r.methods
                and r.path_regex.match("/tasks/handoffs/recent")]
        self.assertTrue(hits)
        self.assertIs(hits[0].endpoint, H.recently_assigned)

    def test_a_task_i_made_for_someone_else(self):
        t = self._task("T-1", assignee_emails=[BEN])
        self.db.commit()
        rows = self._recent()
        self.assertEqual([(r["taskId"], r["how"], r["to"]) for r in rows], [(t.id, "created", [BEN])])
        self.assertEqual(rows[0]["heardAt"], "")

    def test_my_own_tasks_and_unassigned_ones_are_not_handoffs(self):
        self._task("MINE", assignee_emails=[ME])
        self._task("NOBODY", assignee_emails=[])
        both = self._task("BOTH", assignee_emails=[ME, BEN])
        self.db.commit()
        rows = self._recent()
        self.assertEqual([(r["taskId"], r["to"]) for r in rows], [(both.id, [BEN])])

    def test_a_recurring_occurrence_and_a_carried_subtask_are_not_handoffs(self):
        self._task("NEXT", assignee_emails=[BEN], detail="recurring occurrence generated from Close")
        self._task("CARRIED", assignee_emails=[BEN], made=False)
        self.db.commit()
        self.assertEqual(self._recent(), [])

    def test_someone_elses_handoff_is_not_mine(self):
        t = self._task("THEIRS", by=ANA, assignee_emails=[BEN])
        self._assign(t, ANA, [ANA], [BEN], _ago(2))
        self.db.commit()
        self.assertEqual(self._recent(), [])

    def test_a_reassignment_i_made_counts_only_for_who_i_added(self):
        t = self._task("OLD", by=ANA, at=_ago(24 * 30), assignee_emails=[ANA, BEN])
        self._assign(t, ME, [ANA], [ANA, BEN], _ago(5))
        took = self._task("TOOK", by=ANA, at=_ago(24 * 30), assignee_emails=[ME])
        self._assign(took, ME, [ANA], [ME], _ago(4))          # I took it myself
        removed = self._task("DROP", by=ANA, at=_ago(24 * 30), assignee_emails=[ANA])
        self._assign(removed, ME, [ANA, BEN], [ANA], _ago(3))  # I only took Ben off
        bare = self._task("BARE", by=ANA, at=_ago(24 * 30), assignee_emails=[BEN])
        self._act(bare, ME, "assignee_changed", at=_ago(2))    # no recorded change
        self.db.commit()
        rows = self._recent()
        self.assertEqual([(r["taskId"], r["how"], r["to"]) for r in rows], [(t.id, "assigned", [BEN])])

    def test_one_row_a_task_its_latest_handoff(self):
        t = self._task("T-1", at=_ago(30), assignee_emails=[ANA])
        self._assign(t, ME, [BEN], [ANA], _ago(10))
        self.db.commit()
        rows = self._recent()
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["how"], rows[0]["to"]), ("created", [ANA]))
        self.assertGreater(rows[0]["at"], _ago(11))

    def test_a_picker_burst_is_one_handoff_to_everyone_i_added(self):
        # Production 12/11/2026 (TASK-5058): one row per click in the picker.
        t = self._task("BURST", by=ANA, at=_ago(24 * 30), assignee_emails=[BEN, ANA, CAL])
        self._assign(t, ME, [CAL], [CAL, ANA], _ago(3))
        self._assign(t, ME, [CAL, ANA], [CAL, ANA, BEN], _ago(2.99))
        self._assign(t, ME, [CAL, ANA, BEN], [ANA, BEN], _ago(2.98))
        self.db.commit()
        rows = self._recent()
        self.assertEqual([(r["how"], r["to"]) for r in rows], [("assigned", [ANA, BEN])])

    def test_a_handoff_i_took_back_is_no_handoff(self):
        # Production 12/11/2026 (TASK-13139): me off, Sam on, Sam off, me on -
        # the picker writes null for an empty side.
        t = self._task("UNDO", by=ANA, at=_ago(24 * 30), assignee_emails=[ME])
        self._assign(t, ME, [ME], None, _ago(3))
        self._assign(t, ME, None, [BEN], _ago(2.9))
        self._assign(t, ME, [BEN], None, _ago(2.8))
        self._assign(t, ME, None, [ME], _ago(2.7))
        made = self._task("MADE", assignee_emails=[ME], at=_ago(5))
        self._assign(made, ME, [BEN], [ME], _ago(4))   # made for Ben, then taken back
        self.db.commit()
        self.assertEqual(self._recent(), [])

    def test_who_it_was_made_for_survives_a_later_change(self):
        t = self._task("T-1", at=_ago(30), assignee_emails=[ANA])
        self._assign(t, ANA, [BEN], [ANA], _ago(10))   # Ben handed it to Ana
        self.db.commit()
        self.assertEqual(self._recent()[0]["to"], [BEN])

    def test_heard_is_the_first_move_by_a_person_i_handed_it_to(self):
        t = self._task("T-1", at=_ago(5), assignee_emails=[BEN])
        self._act(t, ANA, at=_ago(4))      # someone else
        self._act(t, ME, at=_ago(3))       # me
        self._act(t, BEN, "status_changed", at=_ago(2), detail="changed status to in_progress")
        self._act(t, BEN, at=_ago(1))
        self.db.commit()
        row = self._recent()[0]
        self.assertEqual(row["heardBy"], BEN)
        self.assertLess(row["heardAt"], _ago(1.5))

    def test_the_window(self):
        self._task("OLD", at=_ago(80), assignee_emails=[BEN])
        new = self._task("NEW", at=_ago(10), assignee_emails=[BEN])
        self.db.commit()
        self.assertEqual([r["taskId"] for r in self._recent(72)], [new.id])

    def test_trashed_tasks_and_sections_stay_out(self):
        self._task("GONE", assignee_emails=[BEN], deleted_at=_ago(0.1))
        self._task("SEC", assignee_emails=[BEN], type="section")
        self.db.commit()
        self.assertEqual(self._recent(), [])

    def test_since_is_checked_and_clamped(self):
        with self.assertRaises(HTTPException):
            H._since("not a date")
        far = H._since("2020-01-01T00:00:00Z")
        self.assertGreaterEqual(far, _ago(24 * H.MAX_DAYS + 1))
        self.assertEqual(H._since("2099-01-01T00:00:00")[:10], "2099-01-01")


if __name__ == "__main__":
    unittest.main()
