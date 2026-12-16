"""visible_project_ids reads columns and only the tasks that could name the
person (12/16/2026) - and must answer EXACTLY what the old whole-row scan did.

It runs on every non-manager's poll. The old scan (kept below, word for word,
as the reference) loaded every project and every task with a project as full
rows. This compares the two over deliberately messy data for a range of
people, and checks that the database really is asked for fewer task rows.

    python -m pytest test_visible_project_ids.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from sqlalchemy import event  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
from models import Task, TaskProject, TaskTeam  # noqa: E402
from routers.task_util import (  # noqa: E402
    _email_and_external, email_list, now_iso, task_assignees, team_is_approved,
    team_project_ids, visible_project_ids,
)


def _reference(db, user_or_email) -> set:
    """The scan as it was before 12/16/2026."""
    email, external = _email_and_external(user_or_email)
    ids = set()
    for p in db.query(TaskProject).all():
        if (((p.access_level or "org") == "org" and not external)
                or (p.owner_email or "").lower() == email
                or email in email_list(p.member_emails)):
            ids.add(p.id)
    for t in db.query(TaskTeam).all():
        if not team_is_approved(t):
            continue
        if email in email_list(t.member_emails):
            ids.update(team_project_ids(t))
    for t in db.query(Task).filter(Task.project_id != "").all():
        if email in task_assignees(t):
            ids.add(t.project_id)
            ids.update(p for p in (t.project_ids or []) if p)
    return ids


ANA = "ana@greens.test"
PEOPLE = [ANA, "bo@greens.test", "a_b@greens.test", "axb@greens.test", "dee%z@greens.test",
          "nobody@greens.test", "ren\u00e9@greens.test", 'quo"te@greens.test', "back\\slash@greens.test", ""]


class VisibleProjectIds(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        actual = database.engine.url.database or ""
        if os.path.abspath(actual) != os.path.abspath(_tmp_db.name):
            raise RuntimeError("run this file on its own: python -m pytest test_visible_project_ids.py")
        self.db = database.SessionLocal()
        for m in (Task, TaskTeam, TaskProject):
            self.db.query(m).execution_options(include_deleted=True).delete()
        self.db.commit()
        now = now_iso()
        P = lambda i, **kw: TaskProject(id=i, name=i, created_at=now, modified_at=now, **kw)  # noqa: E731
        T = lambda i, **kw: Task(id=i, title=i, created_at=now, modified_at=now, **kw)        # noqa: E731
        self.db.add_all([
            P("org"), P("org-null", access_level=None),
            P("mine", access_level="restricted", owner_email="Ana@Greens.test"),
            P("member", access_level="restricted", member_emails=[None, "ANA@greens.test", 7]),
            P("closed", access_level="restricted", member_emails=["other@greens.test"]),
            P("by-task", access_level="restricted"), P("by-extra", access_level="restricted"),
            P("by-legacy", access_level="restricted"), P("by-second", access_level="restricted"),
            P("underscore", access_level="restricted"), P("x-only", access_level="restricted"),
            P("percent", access_level="restricted"), P("accent", access_level="restricted"),
            P("quote", access_level="restricted"), P("slash", access_level="restricted"),
            P("binned", access_level="restricted", deleted_at=now), P("binned-task", access_level="restricted"),
            P("team-one", access_level="restricted"), P("team-two", access_level="restricted"),
            P("personal-team", access_level="restricted"), P("spaced", access_level="restricted"),
            P("empty-entry", access_level="restricted"),
            TaskTeam(id="t-ok", name="Ops", member_emails=[ANA, None], project_ids=["team-one", "team-two"]),
            TaskTeam(id="t-pending", name="Mine", member_emails=[ANA], project_ids=["personal-team"],
                     approval_status="pending"),
            T("a", project_id="by-task", assignee_emails=["Ana@greens.test"], assignee_email="ana@greens.test"),
            T("b", project_id="by-task", project_ids=["by-extra", ""], assignee_emails=[ANA]),
            T("c", project_id="by-legacy", assignee_emails=[], assignee_email="  ANA@greens.test "),
            T("d", project_id="by-second", assignee_emails=["bo@greens.test", ANA]),
            T("e", project_id="closed", assignee_emails=["bo@greens.test"], assignee_email=ANA),   # the list wins
            T("f", project_id="underscore", assignee_emails=["a_b@greens.test"]),
            T("g", project_id="x-only", assignee_emails=["axb@greens.test"]),
            T("h", project_id="percent", assignee_emails=["dee%z@greens.test"]),
            T("i", project_id="accent", assignee_emails=["ren\u00e9@greens.test"]),
            T("j", project_id="quote", assignee_emails=['quo"te@greens.test']),
            T("k", project_id="slash", assignee_emails=["back\\slash@greens.test"]),
            T("l", project_id="binned-task", assignee_emails=[ANA], deleted_at=now),
            T("m", project_id="", assignee_emails=[ANA]),
            T("n", project_id=None, assignee_emails=[ANA]),
            T("o", project_id="spaced", assignee_emails=[" ana@greens.test "]),      # not Ana: the list is exact
            T("p", project_id="empty-entry", assignee_emails=["", None, 3]),
        ])
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def test_the_same_answer_as_the_old_scan_for_everyone(self):
        for who in PEOPLE:
            for user in (who, {"email": who, "external": False}, {"email": who, "external": True}):
                with self.subTest(user=user):
                    self.assertEqual(visible_project_ids(self.db, user), _reference(self.db, user))

    def test_what_ana_sees(self):
        self.assertEqual(visible_project_ids(self.db, {"email": ANA, "external": True}),
                         {"mine", "member", "by-task", "by-extra", "by-legacy", "by-second", "team-one", "team-two"})

    def test_an_underscore_in_an_address_does_not_lend_it_another_persons_tasks(self):
        self.assertEqual(visible_project_ids(self.db, {"email": "a_b@greens.test", "external": True}), {"underscore"})
        self.assertEqual(visible_project_ids(self.db, {"email": "axb@greens.test", "external": True}), {"x-only"})

    def test_the_database_is_asked_only_for_the_tasks_that_could_name_the_person(self):
        seen = []

        def spy(conn, cursor, statement, parameters, context, executemany):
            seen.append((statement, parameters))

        event.listen(database.engine, "before_cursor_execute", spy)
        try:
            visible_project_ids(self.db, ANA)
        finally:
            event.remove(database.engine, "before_cursor_execute", spy)
        task_reads = [s for s, _ in seen if "FROM tasks" in s]
        self.assertEqual(len(task_reads), 1)
        self.assertIn("LIKE", task_reads[0].upper())
        self.assertNotIn("tasks.title", task_reads[0])          # columns, not the whole row
        project_reads = [s for s, _ in seen if "FROM task_projects" in s]
        self.assertNotIn("task_projects.name", project_reads[0])


if __name__ == "__main__":
    unittest.main()
