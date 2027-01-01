"""The Recycle Bin's 90-day purge (task_trash._sweep_batch): a binned task and
the subtasks binned with it expire on the same day. Purging the task removed
its subtasks too, and reading the next row of the batch - already gone - then
raised, so the sweep stopped and never reached the expired projects.

Throwaway SQLite, no network.  python -m pytest test_task_trash_purge.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import database  # noqa: E402
import models  # noqa: E402
import task_trash  # noqa: E402
from routers.task_util import now_iso  # noqa: E402

OLD = "2026-01-01T00:00:00+00:00"


class PurgeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskProject, models.TaskActivity):
            self.db.query(m).execution_options(include_deleted=True).delete()
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _binned(self, tid, at=OLD, **kw):
        self.db.add(models.Task(id=tid, code=tid, title=tid, deleted_at=at, deleted_by="a@x.com",
                                created_at=OLD, modified_at=OLD, **kw))
        self.db.commit()

    def _left(self):
        self.db.expire_all()
        return sorted(r[0] for r in self.db.query(models.Task.id).execution_options(include_deleted=True).all())

    def test_a_task_and_its_subtasks_expire_together(self):
        self._binned("a-parent")
        self._binned("b-kid", parent_task_id="a-parent", deleted_with="a-parent")
        self._binned("c-grandkid", parent_task_id="b-kid", deleted_with="a-parent")
        self._binned("d-other")
        self._binned("e-recent", at=now_iso())
        self.assertEqual(task_trash._sweep_batch(90), 2)
        self.assertEqual(self._left(), ["e-recent"])
        self.assertEqual(task_trash._sweep_batch(90), -1)

    def test_expired_projects_go_in_the_same_pass(self):
        self._binned("a-parent")
        self._binned("b-kid", parent_task_id="a-parent", deleted_with="a-parent")
        for pid in ("p1", "p2"):
            self.db.add(models.TaskProject(id=pid, name=pid, deleted_at=OLD, deleted_by="a@x.com"))
        self.db.commit()
        task_trash._sweep_batch(90)
        self.db.expire_all()
        self.assertEqual(self.db.query(models.TaskProject).execution_options(include_deleted=True).count(), 0)


if __name__ == "__main__":
    unittest.main()
