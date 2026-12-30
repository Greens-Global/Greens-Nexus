"""Construction, 12/29/2026 - the field reads: photos, hours, machines, safety, the Overview.

Pins:
  * the Field tab's photos always include the job's own photos (they showed
    only while the job had no daily log);
  * a milestone ticked done in the evening is dated the jobsite's day, not
    UTC's next one; a day the milestone move wrote stays that day;
  * a meter reading is never dated after the jobsite's today, a resend with
    the same Idempotency-Key logs it once, and a reading under the last one
    says so;
  * days since the last incident count from the day the form says, not the
    day it was written up;
  * Put On This Job: a job manager moves a day's hours that carry no job onto
    the job - only the jobsite, only on IN punches with none;
  * the Overview and the Schedule send far fewer statements for the same
    answer (each one is a round trip in production).

Run: python -m pytest test_construction_r3_b_field.py -q -p no:cacheprovider
"""
import os
import tempfile
import uuid
from datetime import date, timedelta

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)

from sqlalchemy import event    # noqa: E402

import construction_safety      # noqa: E402
import construction_tasks       # noqa: E402
import database                 # noqa: E402
import models                   # noqa: E402
from construction_jobs_testkit import (A, ADMIN, CREW, CREW2, MGR_A, OUTSIDER, JobsBase, iso)  # noqa: E402

PHOTO = {"url": "data:image/png;base64,iVBORw0KGgo=", "mime_type": "image/png", "size_bytes": 8}


class Statements:
    """How many statements a block sends."""
    def __enter__(self):
        self.n = 0
        event.listen(database.engine, "before_cursor_execute", self._on)
        return self

    def __exit__(self, *a):
        event.remove(database.engine, "before_cursor_execute", self._on)

    def _on(self, *a):
        self.n += 1


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.NexusNote, models.PropertyAsset, models.PropertyRecord):
            self.db.query(m).delete(synchronize_session=False)
        self.db.commit()

    def stamp(self):
        self.as_(MGR_A)
        self.assertEqual(self.client.post("/construction/projects/pa/task-project", json={}).status_code, 201)
        return self.fresh(models.ConstructionProject, "pa").task_project_id

    def punch_in_out(self, pid, email, start, end, day, jobsite=""):
        for suffix, kind, at in (("in", "in", start), ("out", "out", end)):
            row = models.TimePunch(id=f"{pid}-{suffix}", employee_email=email, kind=kind, at=at, local_date=day,
                                   tz_offset_min=480, voided=0, category="", source="web", created_by=email)
            self.db.add(row)
            if kind == "in" and jobsite:
                row.jobsite = jobsite
        self.db.commit()


class Photos(Base):
    def test_the_jobs_own_photos_stay_when_a_log_is_filed(self):
        self.as_(CREW)
        r = self.client.post("/construction/projects/pa/media", json={**PHOTO, "id": "jobphoto-0001"})
        self.assertEqual(r.status_code, 201, r.text)
        before = [p["id"] for p in self.client.get("/construction/projects/pa/photos").json()["photos"]]
        self.assertEqual(before, ["jobphoto-0001"])
        self.db.add(models.ConstructionDailyLog(id="log-1", project_id="pa", log_date="2026-12-28", status="submitted",
                                                author_email=CREW, created_at=iso(), modified_at=iso(), deleted_at=""))
        self.db.commit()
        after = [p["id"] for p in self.client.get("/construction/projects/pa/photos").json()["photos"]]
        self.assertEqual(after, ["jobphoto-0001"])


class MilestoneDay(Base):
    def test_an_evening_finish_is_the_jobsites_day(self):
        tp = self.stamp()
        t = self.db.query(models.Task).filter_by(project_id=tp, is_milestone=True).first()
        # Sunday 12/27/2026, 6:00 PM in Los Angeles.
        t.completed, t.completed_at, t.status = True, "2026-12-28T02:00:00+00:00", "completed"
        self.db.commit()
        job = self.fresh(models.ConstructionProject, "pa")
        ms = next(m for m in construction_tasks.task_milestones(self.db, job) if m.id == t.id)
        self.assertEqual(ms.actual_date, "2026-12-27")

    def test_a_day_written_as_a_day_stays_that_day(self):
        job = self.fresh(models.ConstructionProject, "pa")
        self.assertEqual(construction_tasks._job_day(self.db, job, "2026-11-01T00:00:00+00:00"), "2026-11-01")
        self.assertEqual(construction_tasks._job_day(self.db, job, "2026-11-01"), "2026-11-01")
        self.assertEqual(construction_tasks._job_day(self.db, job, ""), "")


class Machines(Base):
    def setUp(self):
        super().setUp()
        self.db.add(models.PropertyAsset(id="truck1", name="Truck 1", asset_type="Vehicle",
                                         payload={"name": "Truck 1", "assetType": "Vehicle"}, updated_at=""))
        self.db.add(models.PropertyAsset(id="exc3", name="Excavator 3", asset_type="Heavy Equipment",
                                         payload={"name": "Excavator 3", "assetType": "Heavy Equipment", "hours": 1200},
                                         updated_at="2026-11-01T00:00:00+00:00"))
        self.db.commit()

    def put_on(self, asset):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/fleet", json={"asset_id": asset})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["linkId"]

    def test_a_reading_is_never_dated_after_today(self):
        lk = self.put_on("truck1")
        self.as_(CREW)
        ahead = (date.today() + timedelta(days=3)).isoformat()
        r = self.client.post(f"/construction/fleet-links/{lk}/reading", json={"value": 48210, "date": ahead})
        self.assertEqual(r.status_code, 422, r.text)
        self.assertEqual(r.json()["detail"], "A reading cannot be dated after today.")
        self.assertEqual(self.db.query(models.PropertyRecord).filter_by(property_id="truck1").count(), 0)

    def test_a_resend_logs_it_once(self):
        lk = self.put_on("truck1")
        self.as_(CREW)
        key = {"Idempotency-Key": "reading-key-0001"}
        a = self.client.post(f"/construction/fleet-links/{lk}/reading", json={"value": 48210}, headers=key)
        b = self.client.post(f"/construction/fleet-links/{lk}/reading", json={"value": 48210}, headers=key)
        self.assertEqual((a.status_code, b.status_code), (200, 200), a.text + b.text)
        self.assertEqual(self.db.query(models.PropertyRecord).filter_by(property_id="truck1", collection="odometer").count(), 1)

    def test_a_reading_under_the_last_one_says_so(self):
        lk = self.put_on("exc3")
        self.as_(CREW)
        up = self.client.post(f"/construction/fleet-links/{lk}/reading", json={"value": 1262.5}).json()
        self.assertEqual((up["was"], up["lower"]), (1200, False))
        down = self.client.post(f"/construction/fleet-links/{lk}/reading", json={"value": 125}).json()
        self.assertEqual((down["was"], down["lower"]), (1262.5, True))


class Safety(Base):
    def entry(self, tid, submitted, answers):
        self.db.add(models.DocFormEntry(id=str(uuid.uuid4()), template_id=tid, template_version=1, title="x",
                                        entry_key=str(uuid.uuid4()), answers=answers, company=A, submitted_by=CREW,
                                        submitted_at=submitted, status="submitted", linked_project_id="pa", deleted_at=""))

    def test_days_since_the_incident_count_from_the_day_the_form_says(self):
        job = self.fresh(models.ConstructionProject, "pa")
        today = date(2026, 12, 29)
        # It happened on 12/20 and was written up on 12/28.
        self.entry(construction_safety.INCIDENT_ID, "2026-12-28T18:00:00+00:00", {"incident_date": "2026-12-20"})
        self.entry(construction_safety.TOOLBOX_ID, "2026-12-22T18:00:00+00:00", {"talk_date": "2026-12-21"})
        self.db.commit()
        out = construction_safety.facts(self.db, job, today)
        self.assertEqual((out["lastIncident"], out["daysSinceIncident"], out["lastToolboxTalk"]),
                         ("2026-12-20", 9, "2026-12-21"))

    def test_an_entry_with_no_day_counts_from_the_day_it_was_submitted(self):
        job = self.fresh(models.ConstructionProject, "pa")
        self.entry(construction_safety.INCIDENT_ID, "2026-12-27T02:00:00+00:00", {"what_happened": "x"})   # 12/26, 6:00 PM
        self.entry(construction_safety.INCIDENT_ID, "2026-12-20T18:00:00+00:00", {"incident_date": "2027-03-01"})   # a slip
        self.db.commit()
        out = construction_safety.facts(self.db, job, date(2026, 12, 29))
        self.assertEqual((out["lastIncident"], out["daysSinceIncident"]), ("2026-12-26", 3))


class PutOnThisJob(Base):
    def test_a_manager_moves_a_day_with_no_job_onto_the_job(self):
        day = (date.today() - timedelta(days=2)).isoformat()
        self.punch_in_out("a", CREW, f"{day}T15:00:00+00:00", f"{day}T23:00:00+00:00", day)             # no job: 8 h
        self.punch_in_out("b", CREW2, f"{day}T15:00:00+00:00", f"{day}T19:00:00+00:00", day, "project-pb")   # another job's
        self.as_(MGR_A)
        out = self.client.get("/construction/projects/pa/labor?unplaced=1").json()
        self.assertEqual(out["unplaced"], [{"email": CREW, "date": day, "hours": 8.0}])
        self.assertEqual(out["names"].get(CREW), "Crew Person")
        self.assertNotIn("unplaced", self.client.get("/construction/projects/pa/labor").json())
        self.as_(CREW)                       # the crew is neither shown them nor may move them
        self.assertNotIn("unplaced", self.client.get("/construction/projects/pa/labor?unplaced=1").json())
        self.assertEqual(self.client.post("/construction/projects/pa/labor/place", json={"email": CREW, "date": day}).status_code, 403)
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/labor/place", json={"email": CREW, "date": day})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["punches"], 1)
        a_in, a_out = self.fresh(models.TimePunch, "a-in"), self.fresh(models.TimePunch, "a-out")
        self.assertEqual((a_in.jobsite, a_in.at, a_in.category, a_out.jobsite or ""),
                         ("project-pa", f"{day}T15:00:00+00:00", "", ""))            # only the jobsite, only the IN
        self.assertEqual(self.client.get("/construction/projects/pa/labor").json()["byPerson"], {CREW: 8.0})
        # Never a punch that is already on another job, never someone not on this one, never twice.
        self.assertEqual(self.client.post("/construction/projects/pa/labor/place", json={"email": CREW2, "date": day}).status_code, 409)
        self.assertEqual(self.fresh(models.TimePunch, "b-in").jobsite, "project-pb")
        self.assertEqual(self.client.post("/construction/projects/pa/labor/place", json={"email": OUTSIDER, "date": day}).status_code, 422)
        self.assertEqual(self.client.post("/construction/projects/pa/labor/place", json={"email": CREW, "date": day}).status_code, 409)
        acts = [a.detail for a in self.db.query(models.ConstructionActivity).filter_by(project_id="pa", type="labor_placed")]
        self.assertEqual(len(acts), 1)
        self.assertRegex(acts[0], r"^put Crew Person's hours of \d{2}/\d{2}/\d{4} on this job$")


class ReportsOnly(Base):
    def test_an_outside_executive_reads_none_of_the_field_here(self):
        import cache
        guest = "investor@fund.example"
        self.db.add(models.NexusEmployee(id="e-inv", first_name="Ivy", last_name="Investor", work_email=guest,
                                         status="active", deleted_at="", company=A, identity_type="guest"))
        for m in (models.NexusGroup, models.NexusGroupMember):
            self.db.query(m).delete(synchronize_session=False)
        self.db.add(models.NexusGroup(id="grp-guest-ops", name="Investors", allowed_modules="ops:viewer"))
        self.db.add(models.NexusGroupMember(group_id="grp-guest-ops", email=guest))
        job = self.db.get(models.ConstructionProject, "pa")
        job.executive_emails = [guest, OUTSIDER]
        self.db.commit()
        cache.module_grants.invalidate()
        self.stamp()
        self.as_(CREW)
        self.assertEqual(self.client.post("/construction/projects/pa/punch", json={"id": "p-1", "title": "x"}).status_code, 201)
        self.as_(guest)
        for path in ("connected", "schedule", "labor", "forms", "photos", "equipment"):
            r = self.client.get(f"/construction/projects/pa/{path}")
            self.assertEqual((r.status_code, r.json()["detail"]),
                             (403, "You receive this job's published weekly reports."), path)
        self.assertEqual(self.client.post("/construction/projects/pa/meetings").status_code, 403)
        self.assertEqual(self.client.post("/construction/punch/p-1/done", json={"done": True, "photo": PHOTO}).status_code, 404)
        self.as_(OUTSIDER)                       # an executive who is an employee reads the job (Neil, 12/29/2026)
        self.assertEqual(self.client.get("/construction/projects/pa/connected").status_code, 200)


class TheWindowIsOneStatement(Base):
    def test_hours_with_a_first_day_match_the_all_time_read(self):
        import construction_labor
        day = "2026-11-02"
        self.punch_in_out("a", CREW, f"{day}T15:00:00+00:00", f"{day}T23:00:00+00:00", day, "project-pa")
        self.punch_in_out("n", CREW2, "2026-11-03T05:00:00+00:00", "2026-11-03T13:00:00+00:00", day, "project-pa")   # a night shift
        self.punch_in_out("o", CREW2, "2026-10-20T15:00:00+00:00", "2026-10-20T19:00:00+00:00", "2026-10-20", "project-pa")
        job = self.fresh(models.ConstructionProject, "pa")
        whole = construction_labor.hours(self.db, job)
        self.assertEqual(whole["byPerson"], {CREW: 8.0, CREW2: 12.0})
        with Statements() as s:
            window = construction_labor.hours(self.db, job, date_from="2026-11-01", date_to=day)
        self.assertEqual(s.n, 1)
        self.assertEqual(window["byPerson"], {CREW: 8.0, CREW2: 8.0})
        self.assertEqual(construction_labor.hours(self.db, job, date_from="2026-11-01", only_email=CREW)["byPerson"], {CREW: 8.0})


class FewerRoundTrips(Base):
    def test_the_overview_and_the_schedule_count_their_statements(self):
        self.db.add(models.PropertyAsset(id="prop-1", payload={"name": "Escondido Yard", "asset_kind": "property",
                                                               "entity": "Greens Build"}))
        self.db.add(models.TaskTicket(id="t1", code="T1", subject="Gate", description="x", status="open",
                                      requester_email=MGR_A, company_id=A, property_asset_id="prop-1",
                                      property_name="Escondido Yard", confidential_desk="", created_at=iso(),
                                      modified_at=iso(), deleted_at=""))
        self.db.commit()
        self.stamp()
        self.as_(ADMIN)
        self.assertEqual(self.client.post("/construction/tickets/t1/start-job", json={"project_id": "pa"}).status_code, 201)
        self.assertEqual(self.client.patch("/construction/projects/pa", json={"property_id": "prop-1"}).status_code, 200)
        self.as_(CREW)
        for i in range(3):
            self.assertEqual(self.client.post("/construction/projects/pa/punch",
                                              json={"title": f"Fix {i}", "assignee_emails": [CREW2]}).status_code, 201)
        counts = {}
        for who in (MGR_A, CREW):
            self.as_(who)
            self.client.get("/construction/projects/pa/connected")           # the caches a first read fills
            for path in ("connected", "schedule"):
                with Statements() as s:
                    r = self.client.get(f"/construction/projects/pa/{path}")
                self.assertEqual(r.status_code, 200, r.text)
                counts[(who, path)] = s.n
        # The same job read 12 for the Schedule and 41 / 40 for the Overview
        # before 12/29/2026 (a property, a source ticket, three punch items).
        self.assertLessEqual(counts[(MGR_A, "schedule")], 8)
        self.assertLessEqual(counts[(CREW, "schedule")], 8)
        self.assertLessEqual(counts[(MGR_A, "connected")], 28)
        self.assertLessEqual(counts[(CREW, "connected")], 28)


if __name__ == "__main__":
    import unittest
    unittest.main()
