"""What a job needs, its health, the weather and the off switch (12/29/2026;
construction_attention.py, construction_health.py, routers/construction.py,
job_switch.py, construction_company.py).

Pins: the daily log line names the work days BEFORE today with no submitted
log (today never counts, a gap before a later log does); health and the needs
list count the same milestones; reviewers are told how many punch items wait;
words say "papers" and never "Permit permit"; rows a caller already holds are
not read again; the jobsites' weather is asked together inside one wait and an
outage is not retried on every look; a new address is looked up before the
job's row is locked; a switched-off automation stays off through a database
hiccup; a mistyped team time zone is not a broken clock.

Run: python -m pytest test_construction_r3_a_needs.py -q -p no:cacheprovider
"""
import os
import tempfile
import threading
import time
from datetime import date, timedelta
from types import SimpleNamespace as NS
from unittest import mock

_fd, _DB = tempfile.mkstemp(suffix=".db")
os.close(_fd)
os.environ["DATABASE_URL"] = f"sqlite:///{_DB}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.pop("ANTHROPIC_API_KEY", None)

from fastapi import HTTPException  # noqa: E402
from sqlalchemy import event  # noqa: E402

import construction_attention as ca  # noqa: E402
import construction_company  # noqa: E402
import construction_health as ch  # noqa: E402
import construction_weather  # noqa: E402
import database  # noqa: E402
import job_switch  # noqa: E402
import models  # noqa: E402
import routers.construction as RC  # noqa: E402
from construction_jobs_testkit import A, CREW, MGR_A, JobsBase, iso  # noqa: E402

P = "/construction/projects"
TODAY = date(2026, 12, 30)


class Base(JobsBase):
    tmp_db = _DB

    def punch(self, day, job="pa", em=CREW):
        self.db.add(models.TimePunch(id=f"in-{job}-{day}-{em}", employee_email=em, jobsite=f"project-{job}", kind="in",
                                     at=f"{day}T15:00:00+00:00", local_date=day, voided=0))

    def logged(self, day, status="submitted", job="pa"):
        self.db.add(models.ConstructionDailyLog(id=f"log-{job}-{day}-{status}", project_id=job, log_date=day,
                                                author_email=CREW, status=status, deleted_at=""))

    def needs(self, job=None, **kw):
        self.db.commit()
        job = job or NS(id="pa", task_project_id="")
        return ca.for_jobs(self.db, [job], lambda p: TODAY, kw.pop("health", {}), **kw)[job.id]

    def statements(self, fn):
        n = []
        seen = lambda *a: n.append(1)   # noqa: E731
        event.listen(database.engine, "before_cursor_execute", seen)
        try:
            out = fn()
        finally:
            event.remove(database.engine, "before_cursor_execute", seen)
        return out, len(n)


class TheDailyLogLine(Base):
    def test_today_never_counts(self):
        self.punch("2026-12-30")
        self.punch("2026-12-29")
        self.logged("2026-12-29")
        got = self.needs()
        self.assertEqual([x for x in got["items"] if x["key"] == "log"], [])       # 7 AM, yesterday's log filed
        self.assertEqual(got["onSite"], {"people": [CREW], "last": "2026-12-30"})

    def test_a_gap_before_a_later_log_is_still_owed_and_each_day_is_named(self):
        for d in ("2026-12-22", "2026-12-23", "2026-12-26", "2026-12-28", "2026-12-29"):
            self.punch(d)
        self.logged("2026-12-29")
        self.logged("2026-12-26", status="draft")                                  # a draft is not a filed log
        item = next(x for x in self.needs()["items"] if x["key"] == "log")
        self.assertEqual(item, {"key": "log", "tone": "warn", "tab": "log",
                                "text": "3 work days with no daily log in the last 7 days",
                                "days": ["2026-12-28", "2026-12-26", "2026-12-23"]})   # 12/22 is 8 days back

    def test_one_day_reads_one_day(self):
        self.assertEqual(ca.log_line({"2026-12-29"}, set(), TODAY)["text"], "1 work day with no daily log in the last 7 days")
        self.assertIsNone(ca.log_line({"2026-12-30"}, set(), TODAY))


class Words(Base):
    def test_papers_and_permits(self):
        self.db.add(models.ConstructionJobLink(id="s1", project_id="pa", kind="sub", ref_id="V1", ended_at=""))
        texts = [x["text"] for x in self.needs()["items"]]
        self.assertEqual(texts, ["1 sub with papers out of date"])
        self.assertEqual([x["text"] for x in ca.permit_lines([("Building Permit", "2026-06-22")], TODAY)],
                         ["Building Permit expired 06/22/2026"])
        self.assertEqual([x["text"] for x in ca.permit_lines([("North Patio", "2026-06-22")], TODAY)],
                         ["North Patio permit expired 06/22/2026"])
        self.assertEqual([x["text"] for x in ca.permit_lines([("", "2026-06-22")], TODAY)], ["A permit expired 06/22/2026"])

    def test_reviewers_are_told_how_many_punch_items_wait(self):
        job = NS(id="pa", task_project_id="tp")
        with mock.patch("construction_tasks.punch_waiting", return_value={"pa": 4}) as asked:
            mine = self.needs(job, reviewable={"pa"})
            others = self.needs(job)
        self.assertEqual([x for x in mine["items"] if x["key"] == "punch"],
                         [{"key": "punch", "tone": "warn", "tab": "punch", "text": "4 punch items wait to be verified"}])
        self.assertEqual([x for x in others["items"] if x["key"] == "punch"], [])
        self.assertEqual(asked.call_count, 1)                                         # never asked for the crew
        one = self.needs(job, reviewable={"pa"}, punch_waiting={"pa": 1})
        self.assertEqual([x["text"] for x in one["items"]], ["1 punch item waits to be verified"])


class OneRuleForMilestones(Base):
    def test_health_and_the_needs_list_count_the_same_ones(self):
        job = self.db.get(models.ConstructionProject, "pa")
        job.task_project_id = "tp"
        T = models.Task
        self.db.add(models.TaskProject(id="tp", name="Job A", deleted_at=""))
        # Every task in a job's project carries the project's own `restricted`.
        self.db.add(T(id="top", title="Topped Out", project_id="tp", due_on="2026-01-05", is_milestone=True,
                      completed=False, parent_task_id="", access_level="restricted", deleted_at=""))
        self.db.add(T(id="sub", title="Sub Step", project_id="tp", due_on="2026-01-06", is_milestone=True,
                      completed=False, parent_task_id="top", access_level="restricted", deleted_at=""))
        self.db.add(T(id="next", title="Dried In", project_id="tp", due_on="2099-01-01", is_milestone=True,
                      completed=False, parent_task_id="", access_level="restricted", deleted_at=""))
        self.db.commit()
        self.as_(MGR_A)
        row = next(x for x in self.client.get("/construction/overview").json()["projects"] if x["id"] == "pa")
        self.assertEqual(row["health"]["reasons"], ["1 milestone missed"])
        self.assertEqual(row["health"]["nextMilestone"]["name"], "Dried In")
        self.assertIn("1 milestone missed", [x["text"] for x in row["attention"]])
        self.assertTrue(ch.counted(""))
        self.assertFalse(ch.counted("top"))


class RowsInHand(Base):
    def test_rows_the_caller_holds_are_not_read_again(self):
        job = self.db.get(models.ConstructionProject, "pa")
        job.task_project_id, job.property_id = "tp", "prop1"
        self.db.add(models.Task(id="t1", title="Late", project_id="tp", due_on="2026-12-01", is_milestone=False,
                                completed=False, parent_task_id="", deleted_at=""))
        self.db.add(models.ConstructionRfi(id="q1", project_id="pa", status="open", due_on="2026-12-01", deleted_at=""))
        self.punch("2026-12-29")
        self.db.commit()
        tasks = self.db.query(models.Task).filter_by(project_id="tp").all()
        rfis = self.db.query(models.ConstructionRfi).filter_by(project_id="pa").all()
        today = lambda p: TODAY   # noqa: E731
        construction_company.local_today(self.db, job)
        plain, n_plain = self.statements(lambda: RC.health_for(self.db, [job]))
        held, n_held = self.statements(lambda: RC.health_for(self.db, [job], tasks=tasks, rfis=rfis, last_log={},
                                                             live_properties=set()))
        self.assertEqual((plain, n_plain - n_held), (held, 4))
        self.assertEqual(n_held, 0)
        full, n_full = self.statements(lambda: ca.for_jobs(self.db, [job], today, plain))
        mine, n_mine = self.statements(lambda: ca.for_jobs(
            self.db, [job], today, plain, tasks=tasks, closeout=[], sub_links=[], papers={},
            punches=[("project-pa", CREW, "2026-12-29")], logged={}, punch_waiting={}))
        self.assertEqual((full, n_mine), (mine, 0))
        self.assertGreaterEqual(n_full, 5)
        self.assertEqual([x["key"] for x in mine["pa"]["items"]], ["rfis", "tasks", "log", "property"])

    def test_one_job_is_read_in_few_statements(self):
        for i in range(8):
            self.db.add(self.job(f"j{i}", f"Job {i}", A, managers=[MGR_A], workers=[CREW]))
        job = self.db.get(models.ConstructionProject, "pa")
        job.task_project_id = "tp"
        self.db.add(models.TaskProject(id="tp", name="Job A", deleted_at=""))
        self.db.commit()
        self.as_(MGR_A)
        self.client.get(f"{P}/pa")
        r, n = self.statements(lambda: self.client.get(f"{P}/pa"))
        self.assertEqual(r.status_code, 200)
        print(f"\n[job read] {n} statements")
        self.assertLessEqual(n, 9, n)


class Weather(Base):
    def setUp(self):
        super().setUp()
        RC._WEATHER_DOWN.clear()
        for i in range(6):
            self.db.add(self.job(f"w{i}", f"Site {i}", A, managers=[MGR_A], latitude=33.0 + i, longitude=-117.0,
                                 address=f"{i} Main St"))
        self.db.commit()
        self.as_(MGR_A)

    def test_the_jobsites_are_asked_together(self):
        threads = set()

        def slow(spot, units, cfg):
            threads.add(threading.get_ident())
            time.sleep(0.4)
            return {"projectId": spot.id, "name": spot.name, "weather": {"timezone": "America/Denver"}}
        with mock.patch.object(construction_weather, "site_weather", slow):
            t0 = time.monotonic()
            got = self.client.get("/construction/weather").json()["sites"]
            took = time.monotonic() - t0
        self.assertEqual(len(got), 7)                                   # Job A and the six sites
        self.assertLess(took, 2.0)                                      # 7 x 0.4 s one after another is 2.8 s
        self.assertGreater(len(threads), 1)
        self.assertEqual(self.fresh(models.ConstructionProject, "w0").time_zone, "America/Denver")

    def test_one_wait_for_all_and_an_outage_is_not_retried_on_every_look(self):
        calls = []

        def down(spot, units, cfg):
            calls.append(spot.id)
            raise HTTPException(502, "The weather service is not answering.")
        with mock.patch.object(construction_weather, "site_weather", down):
            first = self.client.get("/construction/weather").json()["sites"]
            n = len(calls)
            again = self.client.get("/construction/weather").json()["sites"]
        self.assertEqual({s["reason"] for s in first}, {"The weather service is not answering."})
        self.assertEqual((len(calls), again), (n, first))               # the second look asked nobody

        def stuck(spot, units, cfg):
            time.sleep(1.5)
            return {"projectId": spot.id, "weather": {}}
        RC._WEATHER_DOWN.clear()
        with mock.patch.object(construction_weather, "site_weather", stuck), mock.patch.object(RC, "_WEATHER_WAIT", 0.3):
            t0 = time.monotonic()
            late = self.client.get("/construction/weather").json()["sites"]
            took = time.monotonic() - t0
        self.assertLess(took, 1.4)
        self.assertEqual({s["reason"] for s in late}, {RC.WEATHER_OUT})
        time.sleep(1.4)                                                  # let the worker threads end


class EditJob(Base):
    def test_a_new_address_is_looked_up_before_the_row_is_locked(self):
        seen = {}

        def find(spot):
            seen["row"] = isinstance(spot, models.ConstructionProject)
            seen["address"] = spot.address
            spot.latitude, spot.longitude = 33.5, -117.1
            return True
        self.as_(MGR_A)
        with mock.patch.object(construction_weather, "geocode", find):
            r = self.client.patch(f"{P}/pa", json={"address": "41000 Main St, Temecula, CA"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(seen, {"row": False, "address": "41000 Main St, Temecula, CA"})       # a copy, not the locked row
        self.assertEqual((r.json()["latitude"], r.json()["longitude"]), (33.5, -117.1))
        with mock.patch.object(construction_weather, "geocode", side_effect=AssertionError("not asked")):
            self.assertEqual(self.client.patch(f"{P}/pa", json={"phase": "Framing"}).status_code, 200)
            same = self.client.patch(f"{P}/pa", json={"address": "41000 Main St, Temecula, CA"})
        self.assertEqual((same.status_code, same.json()["latitude"]), (200, 33.5))

    def test_a_job_taken_back_from_complete_is_no_longer_closed_out(self):
        import construction_closeout
        job = self.db.get(models.ConstructionProject, "pa")
        job.status, job.closeout = "complete", {"closedOutAt": iso(), "closedOutBy": MGR_A}
        self.db.commit()
        calls = []

        def reopen(p):
            calls.append(p.id)
            p.closeout = {k: v for k, v in (p.closeout or {}).items() if k not in ("closedOutAt", "closedOutBy")}
        self.as_(MGR_A)
        with mock.patch.object(construction_closeout, "reopen", reopen, create=True):
            r = self.client.patch(f"{P}/pa", json={"status": "active"})
            self.client.patch(f"{P}/pa", json={"status": "on_hold"})
        self.assertEqual((r.status_code, calls), (200, ["pa"]))
        self.assertNotIn("closedOutAt", r.json()["closeout"])


class OffSwitch(Base):
    def test_a_job_switched_off_stays_off_through_a_database_hiccup(self):
        job_switch.invalidate()
        with mock.patch.object(job_switch, "_read_keys", return_value=frozenset({"construction_field"})):
            self.assertTrue(job_switch.off("construction_field"))
        job_switch._cache["at"] = None                                   # the 30 seconds ran out
        with mock.patch.object(job_switch, "_read_keys", side_effect=RuntimeError("pool timeout")) as read:
            self.assertTrue(job_switch.off("construction_field"))
            self.assertFalse(job_switch.off("another_job"))
            self.assertEqual(read.call_count, 1)                         # a dead database is asked once a window
        job_switch.invalidate()                                          # a change: the last list stands until read
        with mock.patch.object(job_switch, "_read_keys", return_value=frozenset()):
            self.assertFalse(job_switch.off("construction_field"))
        job_switch._cache.update(at=None, keys=frozenset())

    def test_a_process_that_never_read_the_list_runs_everything(self):
        job_switch._cache.update(at=None, keys=frozenset())
        with mock.patch.object(job_switch, "_read_keys", side_effect=RuntimeError("no table yet")):
            self.assertFalse(job_switch.off("construction_field"))
        job_switch._cache.update(at=None, keys=frozenset())


class Clock(Base):
    def test_a_mistyped_team_zone_is_not_a_broken_clock(self):
        job = self.db.get(models.ConstructionProject, "pa")
        job.time_zone = ""
        self.db.commit()
        with mock.patch("shift_expect.team_tz", return_value="Pacific/Nowhere"):
            self.assertEqual(construction_company.zone_of(self.db, job), "America/Los_Angeles")
            self.assertIsInstance(construction_company.local_today(self.db, job), date)
            self.as_(MGR_A)
            self.assertEqual(self.client.get(f"{P}/pa").status_code, 200)
        self.assertLessEqual(abs((construction_company.local_today(self.db, job) - date.today()).days), 1)
        self.assertEqual(timedelta(days=ca.LOG_DAYS).days, 7)


if __name__ == "__main__":
    import unittest
    unittest.main()
