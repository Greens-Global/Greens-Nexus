"""PUT /tasks/order (01/01/2027): new places in the manual order for several
tasks in one call - what a drag writes when the tasks around it share a
position. Roles, walls, one UPDATE, and the delta that tells other tabs.

Throwaway SQLite, no network.  python -m pytest test_task_order.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import HTTPException
from sqlalchemy import event

import database
import models
from routers import tasks as T
from routers.task_util import gen_id

OWNER = {"email": "owner@greensglobal.com", "level": 1}
VIEWER = {"email": "viewer@greensglobal.com", "level": 1}
MANAGER = {"email": "manager@greensglobal.com", "level": 3}
OLD = "2026-01-01T00:00:00+00:00"


class OrderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.assertIn(os.path.basename(_tmp_db.name), database.engine.url.database or "")
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskProject):
            self.db.query(m).execution_options(include_deleted=True).delete()
        self.p = self.project(VIEWER["email"])

    def tearDown(self):
        self.db.close()

    def project(self, viewer=""):
        p = models.TaskProject(id=gen_id(), name="Plan", owner_email=OWNER["email"], access_level="restricted",
                               member_roles={viewer: "viewer"} if viewer else {})
        self.db.add(p)
        self.db.commit()
        return p

    def task(self, tid, position=0.0, **kw):
        kw.setdefault("project_id", self.p.id)
        self.db.add(models.Task(id=tid, title=tid, position=position, access_level="restricted", created_at=OLD,
                                modified_at=OLD, created_by=OWNER["email"], **kw))
        self.db.commit()

    def order(self, user=OWNER, **positions):
        return T.order_tasks(T.TaskOrder(positions=[{"id": k, "position": v} for k, v in positions.items()]),
                             user=user, db=self.db)["moved"]

    def positions(self):
        self.db.expire_all()
        return {t.id: t.position for t in self.db.query(models.Task).all()}

    def test_writes_every_place_in_one_update_and_tells_other_tabs(self):
        for i in range(40):
            self.task(f"t{i}")
        n = []

        def count(_c, _cur, sql, *_a):
            n.append(sql)
        event.listen(database.engine, "before_cursor_execute", count)
        try:
            self.assertEqual(self.order(**{f"t{i}": i - 30.5 for i in range(30)}), 30)
        finally:
            event.remove(database.engine, "before_cursor_execute", count)
        self.assertEqual(len([s for s in n if s.startswith("UPDATE")]), 1)
        self.assertLess(len(n), 12)
        got = self.positions()
        self.assertEqual((got["t0"], got["t29"], got["t30"]), (-30.5, -1.5, 0.0))
        changed = T.list_tasks_delta(since="2026-06-01T00:00:00+00:00", user=MANAGER, db=self.db)["tasks"]
        self.assertEqual(len(changed), 30)

    def test_a_task_the_caller_may_not_change_keeps_its_place(self):
        self.task("a")
        self.task("mine", assignee_email=VIEWER["email"], assignee_emails=[VIEWER["email"]])
        self.task("closed", project_id=self.project().id)
        self.assertEqual(self.order(user=VIEWER, a=5, mine=6, closed=7, nope=8), 1)
        self.assertEqual(self.positions(), {"a": 0.0, "mine": 6.0, "closed": 0.0})
        self.assertEqual(self.order(user=MANAGER, a=5, closed=7), 2)

    def test_a_number_that_is_not_one_is_refused(self):
        self.task("a")
        for bad in (float("nan"), float("inf")):
            with self.assertRaises(HTTPException) as e:
                self.order(a=bad)
            self.assertEqual(e.exception.status_code, 422)
        self.assertEqual(self.order(), 0)


if __name__ == "__main__":
    unittest.main()
