"""Who may file and read on a job (Neil, 12/29/2026; routers/construction.py).

Pins: anyone clocked in or placed at the jobsite that day may file its log and
read the job, inside the company wall; an outside guest named only as an
executive gets the published weekly reports and nothing else, an employee
executive reads the job; everyone who does not manage a job gets its people as
names, never addresses; crew and managers are people working here now,
whatever the walls say; and someone taken off a job no longer writes on it.

Run: python -m pytest test_construction_r3_a_access.py -q -p no:cacheprovider
"""
import os
import tempfile

_fd, _DB = tempfile.mkstemp(suffix=".db")
os.close(_fd)
os.environ["DATABASE_URL"] = f"sqlite:///{_DB}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.pop("ANTHROPIC_API_KEY", None)

import auth  # noqa: E402
import cache  # noqa: E402
import construction_company  # noqa: E402
import models  # noqa: E402
from construction_jobs_testkit import A, CREW, CREW2, MGR_A, MGR_B, OUTSIDER, JobsBase, iso  # noqa: E402

P = "/construction/projects"
GUEST = "investor@outside.example"
TEMP = "temp@greensglobal.com"          # an employee in A who is on no job


class Base(JobsBase):
    tmp_db = _DB

    def setUp(self):
        super().setUp()
        self.db.add(models.NexusEmployee(id="e-guest", first_name="Ivy", last_name="Investor", work_email=GUEST,
                                         status="active", deleted_at="", company="", identity_type="guest"))
        self.db.add(models.NexusEmployee(id="e-temp", first_name="Tess", last_name="Temp", work_email=TEMP,
                                         status="active", deleted_at="", company=A))
        # A guest reaches /construction only through an Access Group's Operations grant.
        for m in (models.NexusGroup, models.NexusGroupMember):
            self.db.query(m).delete(synchronize_session=False)
        self.db.add(models.NexusGroup(id="grp-guest-ops", name="Investors", allowed_modules="ops:viewer"))
        self.db.add(models.NexusGroupMember(group_id="grp-guest-ops", email=GUEST))
        self.db.commit()
        cache.module_grants.invalidate()
        auth.invalidate_external_cache()
        self.today = construction_company.local_today(self.db, self.db.get(models.ConstructionProject, "pa")).isoformat()

    def punch_in(self, email, job="pa", day=None, pid=None):
        self.db.add(models.TimePunch(id=pid or f"in-{email}-{job}-{day or 't'}", employee_email=email, kind="in",
                                     at=iso(), local_date=day or self.today, tz_offset_min=480, category="",
                                     voided=0, jobsite=f"project-{job}", created_at=iso()))
        self.db.commit()

    def log(self, lid, author=CREW, status="submitted", **kw):
        self.db.add(models.ConstructionDailyLog(id=lid, project_id=kw.pop("job", "pa"), log_date=kw.pop("day", self.today),
                                                author_email=author, status=status, notes_raw="poured the slab",
                                                deleted_at="", created_at=iso(), modified_at=iso(), **kw))
        self.db.commit()


class OnSite(Base):
    def test_clocked_in_at_the_jobsite_today_files_and_reads(self):
        self.as_(TEMP)
        self.assertEqual(self.client.get(P).json(), [])                         # on no job: none listed
        self.assertEqual(self.client.post(f"{P}/pa/logs", json={}).status_code, 403)
        self.punch_in(TEMP)
        jobs = self.client.get(P).json()
        self.assertEqual([(j["name"], j["canLog"], j["canEdit"]) for j in jobs], [("Job A", True, False)])
        r = self.client.post(f"{P}/pa/logs", json={"notes_raw": "set forms"})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(self.client.get(f"{P}/pa/logs").status_code, 200)
        self.assertEqual(self.client.post(f"/construction/logs/{r.json()['id']}/submit", json={}).status_code, 200)

    def test_a_published_placement_counts_and_one_called_off_does_not(self):
        S = models.ScheduledShift
        self.db.add(S(id="s1", employee_email=TEMP, work_date=self.today, start_hhmm="07:00", end_hhmm="15:00",
                      published=1, pending_delete=0, jobsite="project-pa", break_min=0, created_at=iso(),
                      weather_status="cancelled"))
        self.db.commit()
        self.as_(TEMP)
        self.assertEqual(self.client.post(f"{P}/pa/logs", json={}).status_code, 403)
        self.db.query(S).filter_by(id="s1").update({"weather_status": ""})
        self.db.commit()
        self.assertEqual(self.client.post(f"{P}/pa/logs", json={}).status_code, 201)

    def test_the_day_owed_is_the_day_they_were_there(self):
        self.punch_in(TEMP, day="2026-12-01")
        self.as_(TEMP)
        self.assertEqual(self.client.post(f"{P}/pa/logs", json={"log_date": "2026-12-02"}).status_code, 403)
        r = self.client.post(f"{P}/pa/logs", json={"log_date": "2026-12-01", "notes_raw": "that day"})
        self.assertEqual(r.status_code, 201, r.text)
        # Not on site today: the job is not theirs to read, the draft still theirs to finish.
        self.assertEqual(self.client.get(f"{P}/pa").status_code, 403)
        self.assertEqual(self.client.patch(f"/construction/logs/{r.json()['id']}", json={"notes_raw": "more"}).status_code, 200)

    def test_the_company_wall_comes_first(self):
        self.punch_in(TEMP, job="pb")                      # company B's job
        self.as_(TEMP)
        self.assertEqual(self.client.get(f"{P}/pb").status_code, 404)
        self.assertEqual(self.client.post(f"{P}/pb/logs", json={}).status_code, 404)
        self.assertEqual(self.client.get(P).json(), [])

    def test_the_site_days_are_read_once_a_request(self):
        from sqlalchemy import event
        import database
        for i in range(6):
            self.db.add(self.job(f"j{i}", f"Job {i}", A, managers=[MGR_A]))
        self.punch_in(TEMP)

        def count():
            n = []
            seen = lambda *a: n.append(1)   # noqa: E731
            event.listen(database.engine, "before_cursor_execute", seen)
            try:
                self.assertEqual(self.client.get(P).status_code, 200)
            finally:
                event.remove(database.engine, "before_cursor_execute", seen)
            return len(n)
        self.as_(TEMP)
        self.client.get(P)
        few = count()
        for i in range(6, 14):
            self.db.add(self.job(f"j{i}", f"Job {i}", A, managers=[MGR_A]))
        self.db.commit()
        self.assertEqual(count(), few)


class Executives(Base):
    def setUp(self):
        super().setUp()
        job = self.db.get(models.ConstructionProject, "pa")
        job.executive_emails = [GUEST, OUTSIDER]
        self.db.add(models.ConstructionRfi(id="q1", project_id="pa", number="RFI-001", subject="Beam size",
                                           status="open", deleted_at="", created_at=iso()))
        self.db.add(models.ConstructionWeeklyReport(id="r1", project_id="pa", week_start="2026-12-14", version=1,
                                                    status="published", title="Week", deleted_at="", sections={}))
        self.db.add(models.ConstructionWeeklyReport(id="r2", project_id="pa", week_start="2026-12-21", version=1,
                                                    status="draft", title="Draft", deleted_at="", sections={}))
        self.db.commit()
        self.log("l1")

    def test_an_outside_guest_gets_the_published_reports_only(self):
        import routers.construction as RC
        self.as_(GUEST)
        for url in (f"{P}/pa/logs", "/construction/logs/l1/media", f"{P}/pa/register/rfis", f"{P}/pa/register/submittals"):
            r = self.client.get(url)
            self.assertEqual((r.status_code, r.json()["detail"]), (403, RC.REPORTS_ONLY), url)
        self.assertEqual([x["id"] for x in self.client.get(f"{P}/pa/reports").json()], ["r1"])
        job = self.client.get(f"{P}/pa").json()
        self.assertEqual((job["reportsOnly"], job["canLog"], job["canEdit"]), (True, False, False))
        self.assertNotIn("health", job)
        self.assertNotIn("targetMoves", job)
        self.assertNotIn("contractValue", job)
        row = next(x for x in self.client.get("/construction/overview").json()["projects"] if x["id"] == "pa")
        self.assertEqual((row["attention"], row["onSite"]["people"]), ([], []))
        self.assertEqual(self.client.get("/construction/weather").json()["sites"], [])

    def test_an_executive_who_is_an_employee_reads_the_job(self):
        self.as_(OUTSIDER)
        self.assertEqual([x["id"] for x in self.client.get(f"{P}/pa/logs").json()], ["l1"])
        self.assertEqual(self.client.get(f"{P}/pa/register/rfis").json()[0]["costImpact"], None)
        self.assertFalse(self.client.get(f"{P}/pa").json()["reportsOnly"])

    def test_a_guest_on_the_crew_reads_like_the_crew(self):
        job = self.db.get(models.ConstructionProject, "pa")
        job.worker_emails = [CREW, GUEST]
        self.db.commit()
        self.as_(GUEST)
        self.assertEqual(self.client.get(f"{P}/pa/logs").status_code, 200)


class NamesNotAddresses(Base):
    def setUp(self):
        super().setUp()
        job = self.db.get(models.ConstructionProject, "pa")
        job.executive_emails, job.superintendent_email = [GUEST], CREW2
        self.db.commit()

    def test_the_crew_sees_names_and_only_its_own_address(self):
        self.as_(CREW)
        for job in (self.client.get(f"{P}/pa").json(), self.client.get(P).json()[0],
                    next(x for x in self.client.get("/construction/overview").json()["projects"] if x["id"] == "pa")):
            self.assertEqual((job["workerEmails"], job["managerEmails"], job["executiveEmails"]), ([CREW], [], []))
            self.assertIsNone(job["superintendentEmail"])
            self.assertEqual((job["workerNames"], job["managerNames"], job["superintendentName"]),
                             (["Crew Person", "Crew2 Person"], ["Mgr Person"], "Crew2 Person"))
            self.assertEqual(job["names"], {CREW: "Crew Person"})
            self.assertNotIn(GUEST, str(job))
            self.assertNotIn(MGR_A, str(job))
            self.assertTrue(job["canLog"])

    def test_a_manager_of_the_job_gets_the_addresses_edit_job_needs(self):
        self.as_(MGR_A)
        job = self.client.get(f"{P}/pa").json()
        self.assertEqual((job["workerEmails"], job["managerEmails"], job["executiveEmails"], job["superintendentEmail"]),
                         ([CREW, CREW2], [MGR_A], [GUEST], CREW2))
        self.assertEqual(job["names"][GUEST], "Ivy Investor")
        self.assertTrue(job["canEdit"] and job["canLog"])

    def test_who_was_on_site_is_names_for_the_crew(self):
        self.punch_in(TEMP)
        self.as_(CREW)
        row = next(x for x in self.client.get("/construction/overview").json()["projects"] if x["id"] == "pa")
        self.assertEqual(row["onSite"]["people"], ["Tess Temp"])
        self.as_(MGR_A)
        row = next(x for x in self.client.get("/construction/overview").json()["projects"] if x["id"] == "pa")
        self.assertEqual(row["onSite"]["people"], [TEMP])


class PeopleOnAJob(Base):
    def walls_off(self):
        self.db.query(models.NexusSetting).filter_by(key="company_walls").delete()
        self.db.commit()
        cache.settings_config.invalidate()
        auth.invalidate_role_cache()

    def test_only_people_working_here_whatever_the_walls_say(self):
        self.walls_off()
        self.as_(MGR_A)
        for body in ({"manager_emails": [MGR_A, "stranger@gmail.com"]}, {"worker_emails": [CREW, "nobody@nowhere.example"]}):
            r = self.client.patch(f"{P}/pa", json=body)
            self.assertEqual(r.status_code, 422, r.text)
            self.assertIn("is not in People", r.json()["detail"])
        self.db.query(models.NexusEmployee).filter_by(work_email=TEMP).update({"status": "offboarded"})
        self.db.commit()
        self.assertEqual(self.client.patch(f"{P}/pa", json={"worker_emails": [CREW, TEMP]}).status_code, 422)
        # An outside address may still receive the report; people already on the job stay.
        ok = self.client.patch(f"{P}/pa", json={"executive_emails": ["owner@outside.example"], "worker_emails": [CREW]})
        self.assertEqual(ok.status_code, 200, ok.text)

    def test_a_point_off_the_map_and_a_wild_figure_are_refused_in_words(self):
        self.as_(MGR_A)
        for body, words in (({"latitude": 999}, "not on the map"), ({"geofence_radius_m": -5}, "radius"),
                            ({"currency": "dollars"}, "three-letter"), ({"contract_value": 1e15}, "too large")):
            r = self.client.patch(f"{P}/pa", json=body)
            self.assertEqual(r.status_code, 422, r.text)
            self.assertIn(words, r.json()["detail"])
        r = self.client.patch(f"{P}/pa", content='{"contract_value": Infinity}', headers={"content-type": "application/json"})
        self.assertEqual(r.status_code, 422)
        self.assertEqual(self.client.get(P).status_code, 200)


class OffTheJob(Base):
    def test_someone_taken_off_a_job_no_longer_writes_on_it(self):
        self.as_(CREW)
        lid = self.client.post(f"{P}/pa/logs", json={"notes_raw": "mine"}).json()["id"]
        self.as_(MGR_A)
        self.assertEqual(self.client.patch(f"{P}/pa", json={"worker_emails": [CREW2]}).status_code, 200)
        self.as_(CREW)
        for r in (self.client.patch(f"/construction/logs/{lid}", json={"notes_raw": "after"}),
                  self.client.post(f"/construction/logs/{lid}/submit", json={}),
                  self.client.post(f"/construction/logs/{lid}/media", json={"kind": "photo", "url": "x"})):
            self.assertEqual((r.status_code, r.json()["detail"]), (403, "You are no longer on this job."))
        self.assertEqual(self.fresh(models.ConstructionDailyLog, lid).notes_raw, "mine")

    def test_another_companys_manager_still_gets_a_404(self):
        self.as_(MGR_B)
        self.assertEqual(self.client.get(f"{P}/pa/activity").status_code, 404)
        self.assertEqual(self.client.get(f"{P}/pa/logs").status_code, 404)


if __name__ == "__main__":
    import unittest
    unittest.main()
