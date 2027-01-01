"""Readers that used to load EVERY task row to find a few (12/16/2026).

The header search, a person's page, a delete and a dependency edit each read
the whole tasks table - every column of every row - to pick out a handful.
They now find the ids from the few columns the test needs and read only
those rows in full. Two things are pinned for each:

- the answer is EXACTLY what the whole-table read gave (the old code is kept
  here as the reference), for a manager, a member, an outsider, a manager of
  another company and an outside guest, over a fixture with a private task, a
  subtask under a private parent, a task in two projects, a finished task and
  a trashed one;
- the reader no longer builds a row for every task.

Throwaway SQLite, no network.  python -m pytest test_task_light_reads.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks  # noqa: E402
from sqlalchemy import event  # noqa: E402

import cache  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
from routers import task_projects as P  # noqa: E402
from routers import tasks as T  # noqa: E402
from routers.task_util import (ParentSight, email_list, gen_id, is_manager, now_iso,  # noqa: E402
                               task_assignees, task_is_visible, task_visible_to, visible_project_ids,
                               wall_tasks)


def _assert_isolated():
    actual = database.engine.url.database or ""
    if os.path.normcase(os.path.abspath(actual)) != os.path.normcase(os.path.abspath(_tmp_db.name)):
        raise RuntimeError(f"{__name__} deletes rows and is pointed at {actual!r}, not its own temp "
                           f"database. Run it on its own: python -m pytest {__name__}.py")


_assert_isolated()

BOSS = {"email": "boss@greensglobal.com", "level": 3}
OWNER = {"email": "owner@greensglobal.com", "level": 1}
MEMBER = {"email": "member@greensglobal.com", "level": 1}     # on the restricted project
OUTSIDER = {"email": "outsider@greensglobal.com", "level": 1}
OTHERCO = {"email": "b@greensglobal.com", "level": 3}         # a manager in another company
EXT = {"email": "guest@vendor.com", "level": 1, "external": True}
EVERYONE = (BOSS, OWNER, MEMBER, OUTSIDER, OTHERCO, EXT)
COA, COB = "co-a", "co-b"
FILLER = 40   # tasks that match nothing: what a whole-table read would build for no reason


class Base(unittest.TestCase):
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
        for m in (models.Task, models.TaskProject, models.TaskTeam, models.TaskPortfolio, models.TaskActivity,
                  models.TaskNotification, models.NexusNotification, models.NexusEmployee, models.NexusSetting,
                  models.TaskDeleteLog):
            self.db.query(m).execution_options(include_deleted=True).delete()
        for u, co in ((BOSS, COA), (OWNER, COA), (MEMBER, COA), (OUTSIDER, COA), (OTHERCO, COB)):
            self.db.add(models.NexusEmployee(id=gen_id(), work_email=u["email"], status="active",
                                             first_name=u["email"].split("@")[0], company=co))
        self.db.commit()
        cache.settings_config.invalidate()
        self.bg = BackgroundTasks()
        self.fixture()

    def tearDown(self):
        self.db.close()
        cache.settings_config.invalidate()

    def task(self, title, **kw):
        kw.setdefault("project_id", "")
        kw.setdefault("company_id", COA)
        kw.setdefault("status", "not_started")
        kw.setdefault("created_by", kw.get("owner_email") or OWNER["email"])
        t = models.Task(id=gen_id(), title=title, code=kw.pop("code", f"T-{gen_id()[:6]}"),
                        attachment_ids=[], activity_ids=[], subtask_ids=[], created_at=now_iso(),
                        modified_at=now_iso(), **kw)
        self.db.add(t)
        self.db.commit()
        return t

    def project(self, name, **kw):
        kw.setdefault("company_id", COA)
        kw.setdefault("owner_email", OWNER["email"])
        p = models.TaskProject(id=gen_id(), name=name, created_at=now_iso(), **kw)
        self.db.add(p)
        self.db.commit()
        return p

    def fixture(self):
        self.open_proj = self.project("Pump Station", access_level="org")
        self.shut_proj = self.project("Pump Vault", access_level="restricted",
                                      member_emails=[MEMBER["email"]])
        self.dark_proj = self.project("Pump Yard", access_level="restricted", owner_email=BOSS["email"])
        self.plain = self.task("Pump inspection", project_id=self.open_proj.id,
                               assignee_email=MEMBER["email"], assignee_emails=[MEMBER["email"]])
        # A private task, and a subtask private only because of it.
        self.private = self.task("Pump budget", access_level="restricted", owner_email=OWNER["email"],
                                 follower_emails=[MEMBER["email"]])
        self.sub = self.task("Pump budget lines", access_level="restricted", parent_task_id=self.private.id,
                             narrowed_by=self.private.id, owner_email=BOSS["email"], created_by=BOSS["email"],
                             assignee_email=OUTSIDER["email"], assignee_emails=[OUTSIDER["email"]])
        self.private.subtask_ids = [self.sub.id]
        # A subtask two levels down under a task with a project: its project is its ancestor's.
        self.top = self.task("Site walk", project_id=self.open_proj.id)
        self.mid = self.task("Pump room", parent_task_id=self.top.id)
        self.leaf = self.task("Pump room valves", parent_task_id=self.mid.id,
                              assignee_email=OWNER["email"], assignee_emails=[OWNER["email"]])
        # In two projects: the restricted one is only its EXTRA project.
        self.multi = self.task("Pump permit", access_level="restricted", owner_email=BOSS["email"],
                               created_by=BOSS["email"], project_id=self.dark_proj.id,
                               project_ids=[self.shut_proj.id])
        self.done = self.task("Pump order", completed=True, status="completed", completed_at=now_iso(),
                              assignee_email=MEMBER["email"], assignee_emails=[MEMBER["email"]])
        self.coded = self.task("Order a filter", code="PUMP-77")
        self.other_co = self.task("Pump lease", company_id=COB, owner_email=OTHERCO["email"],
                                  created_by=OTHERCO["email"])
        self.binned = self.task("Pump manual", deleted_at=now_iso(), deleted_by=OWNER["email"])
        for i in range(FILLER):
            self.task(f"Gate check {i}")
        self.db.commit()
        self.db.expire_all()

    def walls(self, on: bool):
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == "company_walls").delete()
        if on:
            self.db.add(models.NexusSetting(key="company_walls", value="on"))
        self.db.commit()
        cache.settings_config.invalidate()

    def built(self, fn):
        """How many task rows `fn` builds."""
        seen = []

        def on_load(target, _ctx):
            seen.append(target.id)
        event.listen(models.Task, "load", on_load)
        try:
            self.db.expunge_all()
            fn()
        finally:
            event.remove(models.Task, "load", on_load)
        return len(set(seen))


def _old_search_tasks(db, user, q, limit):
    """The task half of GET /tasks/search as it read before: every task row."""
    term = q.strip().lower()
    limit = max(1, min(limit, 20))
    manager = is_manager(user)
    visible = None if manager else visible_project_ids(db, user)
    walled = wall_tasks(db, user, db.query(models.Task).all())
    parents = None if manager else ParentSight(db, walled, user=user)
    tasks = [t for t in walled
             if (term in (t.title or "").lower() or term in (t.code or "").lower())
             and not t.completed
             and (manager or task_is_visible(t, user, visible, parents))]
    project_names = {p.id: p.name for p in T.wall_rows(db, user, db.query(models.TaskProject).all())}
    by_id = {t.id: t for t in db.query(models.Task).all()} if any(t.parent_task_id for t in tasks) else {}

    def shape_task(t):
        parent = by_id.get(t.parent_task_id or "") if t.parent_task_id else None
        proj_id = t.project_id or ""
        cur, depth = t, 0
        while not proj_id and cur is not None and cur.parent_task_id and depth < 20:
            cur = by_id.get(cur.parent_task_id)
            proj_id = (cur.project_id or "") if cur else ""
            depth += 1
        return {"id": t.id, "code": t.code or "", "title": t.title,
                "completed": bool(t.completed), "assigneeId": T._nz(t.assignee_email),
                "projectId": T._nz(t.project_id),
                "projectName": project_names.get(proj_id, ""),
                "parentTitle": (parent.title if parent is not None
                                and (manager or task_visible_to(db, user, parent, visible, parents)) else "")}

    def rank(text):
        t = (text or "").lower()
        return (0 if t.startswith(term) else 1, t)
    shown = sorted(tasks, key=lambda r: rank(r.title))[:limit]
    return [shape_task(t) for t in shown], len(tasks)


class SearchTests(Base):
    def test_search_answers_exactly_as_the_whole_table_read_did(self):
        for walled in (False, True):
            self.walls(walled)
            for q in ("pump", "PUMP-77", "pump room", "gate check 1", "valves", "zz"):
                for user in EVERYONE:
                    for limit in (6, 20):
                        want, total = _old_search_tasks(self.db, user, q, limit)
                        self.db.expire_all()
                        got = T.search_everything(q=q, limit=limit, user=user, db=self.db)
                        self.assertEqual(got["tasks"], want, (walled, q, user["email"], limit))
                        self.assertEqual(got["totals"]["tasks"], total, (walled, q, user["email"], limit))
                        self.db.expire_all()

    def test_the_fixture_shows_each_kind_of_row(self):
        """So the equality above is not two empty lists agreeing."""
        def titles(user, q="pump"):
            return {r["title"] for r in T.search_everything(q=q, limit=20, user=user, db=self.db)["tasks"]}
        self.assertIn("Pump budget", titles(MEMBER))           # private, a follower
        self.assertIn("Pump budget lines", titles(OWNER))      # through its private parent
        self.assertNotIn("Pump budget", titles(OUTSIDER))
        self.assertIn("Pump budget lines", titles(OUTSIDER))   # assigned the subtask alone
        self.assertIn("Pump permit", titles(MEMBER))           # its extra project
        self.assertNotIn("Pump permit", titles(OUTSIDER))
        self.assertEqual(titles(EXT), set())
        self.assertNotIn("Pump order", titles(BOSS))           # finished
        self.assertNotIn("Pump manual", titles(BOSS))          # in the Recycle Bin
        self.assertIn("Pump lease", titles(BOSS))              # another company's, walls off
        self.walls(True)
        self.assertNotIn("Pump lease", titles(BOSS))
        self.assertEqual(titles(OTHERCO), {"Pump lease"})
        leaf = [r for r in T.search_everything(q="valves", limit=6, user=BOSS, db=self.db)["tasks"]][0]
        self.assertEqual((leaf["projectName"], leaf["parentTitle"]), ("Pump Station", "Pump room"))
        sub = [r for r in T.search_everything(q="budget lines", limit=6, user=OUTSIDER, db=self.db)["tasks"]][0]
        self.assertEqual(sub["parentTitle"], "")               # a parent the caller cannot open is not named

    def test_search_builds_only_the_rows_it_matched(self):
        n = self.built(lambda: T.search_everything(q="valves", limit=6, user=BOSS, db=self.db))
        self.assertLessEqual(n, 3)   # the hit and the two tasks above it
        self.assertLess(self.built(lambda: T.search_everything(q="zz", limit=6, user=BOSS, db=self.db)), 1)


class SameSightAsTheListsTests(Base):
    """What the Teams and Portfolios lists keep from a person is named nowhere
    else (12/31/2026): not in the search, not on a person's page."""

    def setUp(self):
        super().setUp()
        now = now_iso()
        boss = BOSS["email"]
        self.db.add(models.TaskTeam(id="tm-own", name="Zebra Private", created_by=boss, approval_status="pending",
                                    member_emails=[boss], created_at=now))
        self.db.add(models.TaskTeam(id="tm-ok", name="Zebra Crew", created_by=boss, approval_status="approved",
                                    member_emails=[boss], created_at=now))
        guests = self.project("Guest Job", access_level="restricted", member_emails=[EXT["email"]])
        pid = guests if isinstance(guests, str) else guests.id
        self.db.add(models.TaskPortfolio(id="pf-hid", name="Zebra Acquisition", owner_email=boss, project_ids=[],
                                         created_at=now))
        self.db.add(models.TaskPortfolio(id="pf-on", name="Zebra Jobs", owner_email=boss, project_ids=[pid],
                                         created_at=now))
        self.db.commit()

    def test_search_names_what_the_lists_name(self):
        for who in (BOSS, MEMBER, OUTSIDER, EXT):
            got = T.search_everything("zebra", 20, who, self.db)
            self.assertEqual({t["id"] for t in got["teams"]},
                             {t["id"] for t in P.list_teams(who, self.db) if "Zebra" in t["name"]}, who["email"])
            self.assertEqual({p["id"] for p in got["portfolios"]},
                             {p["id"] for p in P.list_portfolios(who, self.db) if "Zebra" in p["name"]}, who["email"])
            self.assertEqual(got["totals"]["teams"], len(got["teams"]))
        self.assertEqual([t["id"] for t in T.search_everything("zebra", 20, OUTSIDER, self.db)["teams"]], ["tm-ok"])
        self.assertEqual([p["id"] for p in T.search_everything("zebra", 20, EXT, self.db)["portfolios"]], ["pf-on"])
        self.assertEqual(len(T.search_everything("zebra", 20, BOSS, self.db)["teams"]), 2)

    def test_a_persons_page_names_only_the_teams_the_list_does(self):
        # The guest is on none of its projects, so the list keeps it from them too.
        for who, want in ((OUTSIDER, {"tm-ok"}), (EXT, set()), (BOSS, {"tm-ok", "tm-own"})):
            page = T.person_profile(BOSS["email"], who, self.db)
            self.assertEqual({t["id"] for t in page["teams"]}, want)


class MissedIsNotDoneTests(Base):
    def test_a_missed_occurrence_is_not_counted_as_completed(self):
        who = MEMBER["email"]
        before = T.person_profile(who, BOSS, self.db)["stats"]["completed"]
        self.task("Nobody did this", status="missed", completed=True, completed_at="", assignee_email=who,
                  assignee_emails=[who])
        self.task("Done", status="completed", completed=True, completed_at=now_iso(), assignee_email=who,
                  assignee_emails=[who])
        self.db.commit()
        page = T.person_profile(who, BOSS, self.db)
        self.assertEqual(page["stats"]["completed"], before + 1)
        self.assertIn("missed", {t["status"] for t in page["tasks"]["assigned"]})     # still listed

    def test_the_export_does_not_call_it_completed(self):
        import asyncio
        import io
        from openpyxl import load_workbook
        who = MEMBER["email"]
        self.task("Nobody did this", status="missed", completed=True, completed_at="", assignee_email=who,
                  assignee_emails=[who])
        self.db.commit()
        answer = T.export_tasks_excel(assignee=who, user=BOSS, db=self.db)

        async def read():
            return b"".join([c async for c in answer.body_iterator])
        rows = list(load_workbook(io.BytesIO(asyncio.run(read()))).active.values)
        row = next(r for r in rows if r[1] == "Nobody did this")
        self.assertEqual((row[11], row[12]), ("Missed", "No"))


class StatesTests(Base):
    """GET /tasks/states: up to 50 tasks, answered in a handful of statements."""

    def test_it_admits_exactly_what_opening_each_task_would(self):
        ids = [t.id for t in self.db.query(models.Task).all()]
        self.assertGreater(len(ids), 40)
        for walls in (False, True):
            self.walls(walls)
            for user in EVERYONE:
                want = set()
                for i in ids[:50] + [self.leaf.id, self.sub.id, self.multi.id]:
                    try:
                        want.add(T._wall_task(self.db, user, i).id)
                    except T.HTTPException:
                        pass
                got = set()
                for i in range(0, len(ids), 50):
                    got |= set(T.task_states(ids=",".join(ids[i:i + 50]), user=user, db=self.db)["tasks"])
                self.assertEqual(got & set(ids[:50] + [self.leaf.id, self.sub.id, self.multi.id]), want,
                                 (user["email"], walls))

    def test_a_private_subtask_is_seen_through_its_ancestors_project(self):
        deep = self.task("Deep", access_level="restricted", parent_task_id=self.mid.id, owner_email=BOSS["email"])
        lost = self.task("Lost", access_level="restricted", parent_task_id=self.private.id, owner_email=BOSS["email"])
        got = T.task_states(ids=f"{deep.id},{lost.id},nothing", user=OUTSIDER, db=self.db)["tasks"]
        self.assertEqual(set(got), {deep.id})

    def test_the_statements_do_not_grow_with_the_tasks(self):
        rows = [self.task(f"P{i}", access_level="restricted", project_id=self.shut_proj.id, owner_email=BOSS["email"])
                for i in range(30)]
        # ...and subtasks that reach a project only through their parent.
        rows += [self.task(f"S{i}", access_level="restricted", parent_task_id=self.mid.id, owner_email=BOSS["email"])
                 for i in range(15)]
        ids = ",".join(t.id for t in rows)
        sent = []

        def count(*_a):
            sent.append(1)
        event.listen(database.engine, "before_cursor_execute", count)
        try:
            self.db.expunge_all()
            got = T.task_states(ids=ids, user=MEMBER, db=self.db)["tasks"]
        finally:
            event.remove(database.engine, "before_cursor_execute", count)
        self.assertEqual(len(got), 45)
        self.assertLessEqual(len(sent), 12)


def _old_profile(db, user, email):
    """The task half of GET /tasks/people/{email} as it read before."""
    manager = is_manager(user)
    visible = None if manager else visible_project_ids(db, user)
    walled = wall_tasks(db, user, db.query(models.Task).all())
    parents = None if manager else ParentSight(db, walled, user=user)
    rows = [t for t in walled if manager or task_is_visible(t, user, visible, parents)]
    me = (user.get("email") or "").strip().lower()

    def on_it(t, who):
        return who and (who in task_assignees(t) or who in email_list(t.follower_emails))

    def newest(items):
        return [t.id for t in sorted(items, key=lambda t: (bool(t.completed), t.due_on or "9999", t.title.lower()))]
    assigned = [t for t in rows if email in task_assignees(t)]
    return {
        "assigned": newest(assigned),
        "assignedByYou": newest([t for t in assigned if (t.created_by or "").lower() == me]),
        "created": newest([t for t in rows if (t.created_by or "").lower() == email
                           and email not in task_assignees(t)]),
        "collaboratingWithYou": newest([] if me == email else
                                       [t for t in rows if on_it(t, email) and on_it(t, me)]),
    }, {"open": len([t for t in assigned if not t.completed]),
        "completed": len([t for t in assigned if t.completed])}


class PersonPageTests(Base):
    def test_a_persons_page_answers_exactly_as_the_whole_table_read_did(self):
        for walled in (False, True):
            self.walls(walled)
            for who in (OWNER, MEMBER, OUTSIDER, BOSS, OTHERCO, EXT):
                for user in EVERYONE:
                    try:
                        got = T.person_profile(who["email"], user=user, db=self.db)
                    except T.HTTPException:
                        continue   # someone over the wall has no page
                    self.db.expire_all()
                    want, stats = _old_profile(self.db, user, who["email"])
                    self.db.expire_all()
                    key = (walled, who["email"], user["email"])
                    self.assertEqual({k: [r["id"] for r in v] for k, v in got["tasks"].items()}, want, key)
                    self.assertEqual({k: got["stats"][k] for k in ("open", "completed")}, stats, key)

    def test_the_page_shows_each_bucket(self):
        page = T.person_profile(MEMBER["email"], user=OWNER, db=self.db)
        ids = {k: {r["id"] for r in v} for k, v in page["tasks"].items()}
        self.assertEqual(ids["assigned"], {self.plain.id, self.done.id})
        self.assertEqual(ids["assignedByYou"], {self.plain.id, self.done.id})
        self.assertEqual(page["stats"]["completed"], 1)
        mine = T.person_profile(OWNER["email"], user=MEMBER, db=self.db)
        self.assertIn(self.private.id, {r["id"] for r in mine["tasks"]["created"]})
        # MEMBER follows OWNER's private task; OWNER is on nothing with them as an assignee.
        both = T.person_profile(OUTSIDER["email"], user=BOSS, db=self.db)
        self.assertEqual({r["id"] for r in both["tasks"]["assigned"]}, {self.sub.id})

    def test_overdue_is_counted_on_the_persons_own_day(self):
        from datetime import datetime, timedelta, timezone
        import item_due
        # Fourteen hours ahead in the second half of the UTC day, eleven
        # behind in the first: their day is never the server's while this runs.
        zone = "Pacific/Kiritimati" if datetime.now(timezone.utc).hour >= 12 else "Pacific/Pago_Pago"
        far = "far@greensglobal.com"
        self.db.add(models.NexusEmployee(id=gen_id(), work_email=far, status="active", first_name="Far",
                                         company=COA, time_zone=zone))
        self.db.commit()
        today = item_due.local_today(zone)
        self.task("Due today", assignee_emails=[far], due_on=today.isoformat())
        self.task("Due yesterday", assignee_emails=[far], due_on=(today - timedelta(days=1)).isoformat())
        page = T.person_profile(far, user=BOSS, db=self.db)
        self.assertEqual(page["stats"]["open"], 2)
        self.assertEqual(page["stats"]["overdue"], 1)   # a task due today is not late yet

    def test_the_page_builds_only_that_persons_rows(self):
        n = self.built(lambda: T.person_profile(OUTSIDER["email"], user=BOSS, db=self.db))
        self.assertLessEqual(n, 2)   # the one task they hold (and its parent at most)


def _old_project_tree(db, project_id):
    """routers.task_projects._project_task_tree as it read every task row."""
    by_id = {t.id: t for t in db.query(models.Task).all()}
    roots = [t for t in by_id.values()
             if (t.project_id or "") == project_id and not (t.parent_task_id or "")]
    roots.sort(key=lambda t: ((t.position if t.position is not None else 0.0), t.created_at or ""))
    out, seen = [], set()

    def walk(t):
        if t.id in seen:
            return
        seen.add(t.id)
        out.append(t)
        for sid in (t.subtask_ids or []):
            child = by_id.get(sid)
            if child is not None:
                walk(child)

    for r in roots:
        walk(r)
    return [t.id for t in out]


class ProjectTreeTests(Base):
    """A project's snapshot (template preview, Save as Template, Duplicate)
    read every task row to find one project's; it now reads that project's
    rows and the subtasks they list, and hands back the same rows in the
    same order."""
    def tree(self):
        p = self.open_proj
        self.top.subtask_ids, self.mid.subtask_ids = [self.mid.id], [self.leaf.id]
        self.top.position, self.plain.position = 2.0, 1.0
        hidden = self.task("Pump payroll", project_id=p.id, access_level="restricted",
                           owner_email=BOSS["email"], position=3.0)
        # A step kept under a task here though its own project is another one,
        # a listed step that is in the Trash, one that no longer exists, a
        # step listed twice and a list that loops back on its parent.
        guest = self.task("Borrowed step", project_id=self.shut_proj.id, parent_task_id=hidden.id)
        gone = self.task("Binned step", parent_task_id=hidden.id, deleted_at=now_iso())
        loop = self.task("Loop step", parent_task_id=hidden.id)
        loop.subtask_ids = [hidden.id]
        hidden.subtask_ids = [guest.id, gone.id, "no-such-task", loop.id, guest.id, None]
        # In this project only as an EXTRA project, and a subtask that names
        # the project itself: neither is one of its top-level rows.
        self.task("Elsewhere first", project_id=self.dark_proj.id, project_ids=[p.id])
        self.task("Named but nested", project_id=p.id, parent_task_id=self.plain.id)
        self.db.commit()
        self.db.expire_all()
        return p

    def test_a_projects_tree_is_exactly_what_the_whole_table_read_gave(self):
        self.tree()
        for pid in (self.open_proj.id, self.shut_proj.id, self.dark_proj.id, ""):
            want = _old_project_tree(self.db, pid)
            self.db.expire_all()
            self.assertEqual([t.id for t in P._project_task_tree(self.db, pid)], want, pid)
            self.db.expire_all()
        self.assertEqual(len(_old_project_tree(self.db, self.open_proj.id)), 7)
        self.assertEqual(P._project_task_tree(self.db, "no-such-project"), [])

    def test_the_tree_builds_only_that_projects_rows(self):
        pid = self.tree().id
        n = self.built(lambda: P._project_task_tree(self.db, pid))
        self.assertLessEqual(n, 9)      # not the filler, not the other projects' tasks


class DependencyTests(Base):
    """A delete and a dependency edit find the tasks that name this one from
    the id lists alone."""
    def edges(self):
        d = self.task("Blocker")
        a = self.task("Waits A", blocked_by_ids=[d.id])
        b = self.task("Waits B", blocked_by_ids=[d.id])
        c = self.task("Held up", blocking_ids=[d.id])
        d.blocking_ids, d.blocked_by_ids = [a.id, b.id], [c.id]
        self.db.commit()
        return d, a, b, c

    def stamps(self):
        self.db.expire_all()
        return {t.id: (t.modified_at, list(t.blocked_by_ids or []), list(t.blocking_ids or []))
                for t in self.db.query(models.Task).all()}

    def test_delete_cuts_the_same_links_and_touches_nothing_else(self):
        d, a, b, c = self.edges()
        before = self.stamps()
        T.delete_task(d.id, self.bg, user=BOSS, db=self.db)
        after = self.stamps()
        self.assertNotIn(d.id, after)
        self.assertEqual((after[a.id][1], after[b.id][1], after[c.id][2]), ([], [], []))
        for tid in (a.id, b.id, c.id):
            self.assertNotEqual(after[tid][0], before[tid][0])
        untouched = set(after) - {a.id, b.id, c.id}
        self.assertEqual({i: after[i] for i in untouched}, {i: before[i] for i in untouched})

    def test_delete_builds_only_the_rows_it_changes(self):
        did = self.edges()[0].id
        n = self.built(lambda: T.delete_task(did, self.bg, user=BOSS, db=self.db))
        self.assertLessEqual(n, 4)   # the task and the three that named it

    def test_a_dependency_edit_writes_the_same_other_ends(self):
        d, a, b, c = self.edges()
        before = self.stamps()
        T.update_task(a.id, T.TaskUpdate(blocked_by_ids=[]), self.bg, user=BOSS, db=self.db)
        after = self.stamps()
        self.assertEqual(after[d.id][2], [b.id])
        untouched = set(after) - {a.id, d.id}
        self.assertEqual({i: after[i] for i in untouched}, {i: before[i] for i in untouched})
        # The other end is the truth for what the edge was: a link only the
        # other task still carries is found and taken off too.
        e = self.task("One sided", blocked_by_ids=[d.id])
        T.update_task(d.id, T.TaskUpdate(blocking_ids=[b.id]), self.bg, user=BOSS, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.Task, e.id).blocked_by_ids, [])
        self.assertEqual(self.db.get(models.Task, b.id).blocked_by_ids, [d.id])

    def test_a_dependency_edit_builds_only_the_rows_it_changes(self):
        aid = self.edges()[1].id
        n = self.built(lambda: T.update_task(aid, T.TaskUpdate(blocked_by_ids=[]), self.bg, user=BOSS, db=self.db))
        self.assertLessEqual(n, 6)


if __name__ == "__main__":
    unittest.main()
