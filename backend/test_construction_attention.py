"""What a job needs, in words (Neil, 12/27/2026; construction_attention.py and
the At Risk rule in construction_health.py).

Pins: a missed milestone or 10 points behind the schedule makes a job At Risk;
the list says permits, overdue tasks, subs with papers out of date and work
days with no daily log, the worst first; a subtask is never counted (12/29/2026:
the old "private" level it left out is one Tasks cannot store - every task in
a job's project carries the project's `restricted`); each job is judged on its
own today; and the statements do not grow with the jobs.

Run: python -m pytest test_construction_attention.py -q
"""
import os
import tempfile
from datetime import date
from types import SimpleNamespace as NS

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

from sqlalchemy import event                 # noqa: E402
import construction_attention as ca          # noqa: E402
import construction_health as ch             # noqa: E402
import models                                # noqa: E402
from construction_jobs_testkit import CREW, JobsBase  # noqa: E402

TODAY = date(2026, 12, 27)


class Health(JobsBase):
    tmp_db = _tmp.name

    def h(self, pct, **kw):
        p = models.ConstructionProject(id="x", status="active", percent_complete=pct, property_id="a", **{
            "start_on": "2026-01-01", "target_finish_on": "2027-01-01", **kw})
        return ch.health(p, today=TODAY)

    def test_ten_points_behind_is_at_risk_nine_is_not(self):
        exp = round((TODAY - date(2026, 1, 1)).days / 365 * 100)
        self.assertEqual(self.h(exp - ch.BEHIND_POINTS - 1)["state"], "at_risk")
        self.assertEqual(self.h(exp - ch.BEHIND_POINTS + 2)["state"], "on_track")

    def test_a_missed_milestone_is_at_risk_even_on_schedule(self):
        ms = models.ConstructionMilestone(id="m", name="Final", target_date="2026-12-20", status="upcoming")
        p = models.ConstructionProject(id="x", status="active", percent_complete=99, property_id="a",
                                       start_on="2026-01-01", target_finish_on="2027-01-01")
        self.assertEqual(ch.health(p, milestones=[ms], today=TODAY)["state"], "at_risk")


class Words(JobsBase):
    tmp_db = _tmp.name

    def test_at_risk_always_says_why(self):
        """01/01/2027: a job behind its schedule, or with a milestone missed in the
        old register, read At Risk beside "Nothing needs a look"."""
        ms = models.ConstructionMilestone(id="m", name="Final", target_date="2026-12-20", status="upcoming")
        p = models.ConstructionProject(id="x", status="active", percent_complete=10, property_id="a",
                                       start_on="2026-01-01", target_finish_on="2027-01-01")
        h = ch.health(p, milestones=[ms], today=TODAY)
        self.assertEqual(h["state"], "at_risk")
        got = ca.for_jobs(self.db, [p], lambda _p: TODAY, {"x": h})["x"]["items"]
        self.assertEqual([x["text"] for x in got], ["1 milestone missed", "10% done where the schedule expects 99%"])

    def test_permits_group_by_the_first_day_to_lapse(self):
        six = [(f"P{i}", "2027-02-02") for i in range(6)] + [("Late", "2027-05-04")]
        self.assertEqual([x["text"] for x in ca.permit_lines(six, TODAY)], ["6 permits expire 02/02/2027, in 37 days"])
        got = ca.permit_lines([("North Patio", "2026-06-22"), ("Sign", "2027-01-05")], TODAY)
        self.assertEqual([(x["text"], x["tone"]) for x in got],
                         [("North Patio permit expired 06/22/2026", "bad"), ("1 permit expires 01/05/2027, in 9 days", "bad")])
        self.assertEqual(ca.permit_lines([("", ""), ("Far", "2028-01-01")], TODAY), [])

    def seed(self, pid, tp):
        T = models.Task
        for i, (due, ms, parent, done) in enumerate([("2026-12-20", False, "", False), ("2026-12-20", True, "", False),
                                                     ("2026-12-20", False, f"{pid}-t0", False), ("2026-12-20", False, "", True),
                                                     ("2026-12-27", False, "", False)]):
            self.db.add(T(id=f"{pid}-t{i}", title="x", project_id=tp, due_on=due, is_milestone=ms, access_level="restricted",
                          completed=done, parent_task_id=parent, deleted_at=""))
        self.db.add(models.ConstructionCloseoutRecord(id=f"{pid}-p", project_id=pid, kind="permit", title="Patio",
                                                      end_on="2027-02-02", deleted_at=""))
        self.db.add(models.ConstructionJobLink(id=f"{pid}-s", project_id=pid, kind="sub", ref_id="V1", ended_at=""))
        # A log was filed for 12/22; 12/23 is owed; 12/19 is more than 7 days back.
        self.db.add(models.ConstructionDailyLog(id=f"{pid}-log", project_id=pid, log_date="2026-12-22", author_email=CREW,
                                                status="submitted", deleted_at=""))
        for d in ("2026-12-22", "2026-12-23", "2026-12-19"):
            self.db.add(models.TimePunch(id=f"{pid}-{d}", employee_email=CREW, jobsite=f"project-{pid}", kind="in", at=f"{d}T15:00:00+00:00", local_date=d, voided=0))
        self.db.commit()

    def run_for(self, jobs):
        n = []
        eng = self.db.get_bind()
        count = lambda *a: n.append(1)   # noqa: E731
        event.listen(eng, "before_cursor_execute", count)
        try:
            out = ca.for_jobs(self.db, jobs, lambda p: TODAY, {j.id: {"lastLogDate": "2026-12-22"} for j in jobs})
        finally:
            event.remove(eng, "before_cursor_execute", count)
        return out, len(n)

    def test_the_list_is_in_words_worst_first_and_batched(self):
        for pid in ("pa", "pz"):
            self.seed(pid, f"tp-{pid}")
        jobs = [NS(id=pid, task_project_id=f"tp-{pid}") for pid in ("pa", "pz")]
        one, n1 = self.run_for(jobs[:1])
        two, n2 = self.run_for(jobs)
        self.assertEqual(n1, n2)
        self.assertEqual([x["text"] for x in one["pa"]["items"]],
                         ["1 milestone missed", "1 permit expires 02/02/2027, in 37 days", "1 task overdue",
                          "1 sub with papers out of date", "1 work day with no daily log in the last 7 days"])
        self.assertEqual([x.get("days") for x in one["pa"]["items"] if x["key"] == "log"], [["2026-12-23"]])
        self.assertEqual(one["pa"]["onSite"], {"people": [CREW], "last": "2026-12-23"})
        self.assertEqual(two["pz"], one["pa"])
        self.assertEqual(ca.for_jobs(self.db, [], lambda p: TODAY, {}), {})


if __name__ == "__main__":
    import unittest
    unittest.main()
