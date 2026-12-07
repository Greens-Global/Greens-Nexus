"""One Person (Neil, 12/05/2026, the integration pass) - person_holds.py.

Pins:
  * who may read what a person holds: the person, HR for them (an
    Administrator inside their reach), and their manager line - anyone else
    gets "not found", never "you may not see this";
  * a row is there only when the person holds something, each from its own
    module (jobs, tickets ASSIGNED to them, items, workflows they own, access
    groups, the settings that name them);
  * a NAME appears only where the reader could open the thing: a job behind
    the wall is counted for the person and named for nobody who could not
    read it; a private asset is not there at all;
  * Remove From Access Groups is an Administrator's own action, never on
    yourself, never under a job role, each group through Roles & Access's own
    checks - and the read changes nothing;
  * away over a date says the dates only - never the type or the note - and a
    part-day request is not "away".

Run: python -m pytest test_person_holds.py -q
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

import models                                   # noqa: E402
import person_holds                             # noqa: E402
from construction_jobs_testkit import A, ADMIN, B, CREW, CREW2, MGR_A, MGR_B, OUTSIDER, JobsBase, iso  # noqa: E402


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.Workflow, models.TimeOffRequest, models.HrLeaveRequest, models.KbDocument,
                  models.KbCourseAssignment):
            self.db.query(m).delete()
        crew = self.emp(CREW)
        crew.manager_email = MGR_A
        self.db.commit()

    def emp(self, email):
        return self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).one()

    def get(self, email, who):
        self.as_(who)
        return self.client.get(f"/person-holds/e-{email}")

    def rows(self, email, who):
        r = self.get(email, who)
        self.assertEqual(r.status_code, 200, r.text)
        return {row["key"]: row for row in r.json()["rows"]}


class WhoMayRead(Base):
    def test_the_person_their_manager_and_hr_read_it_and_nobody_else(self):
        for who in (CREW, MGR_A, ADMIN):
            self.assertEqual(self.get(CREW, who).status_code, 200, who)
        for who in (CREW2, OUTSIDER, MGR_B):
            r = self.get(CREW, who)
            self.assertEqual((r.status_code, r.json()["detail"]), (404, "Person not found"), who)
        self.assertEqual(self.get("nobody@greensglobal.com", ADMIN).status_code, 404)

    def test_me_is_my_own_list(self):
        self.as_(CREW)
        r = self.client.get("/person-holds/me")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([row["key"] for row in r.json()["rows"]], ["jobs"])
        self.assertFalse(r.json()["canLeaveGroups"])


class WhatAPersonHolds(Base):
    def setUp(self):
        super().setUp()
        d = self.db
        d.add(models.TaskTicket(id="t1", code="T1", subject="Gate", status="open", requester_email=OUTSIDER,
                                assignee_email=CREW, company_id=A, created_at=iso(), modified_at=iso()))
        d.add(models.TaskTicket(id="t2", code="T2", subject="Old", status="closed", requester_email=OUTSIDER,
                                assignee_email=CREW, company_id=A, created_at=iso(), modified_at=iso()))
        d.add(models.TaskTicket(id="t3", code="T3", subject="Theirs", status="open", requester_email=CREW,
                                assignee_email=MGR_A, company_id=A, created_at=iso(), modified_at=iso()))
        d.add(models.TaskTicket(id="t4", code="T4", subject="Private", status="open", requester_email=OUTSIDER,
                                assignee_email=CREW, company_id=A, created_at=iso(), modified_at=iso(),
                                confidential_desk="hr"))
        d.add(models.Item(id="i1", name="Drill", status="permanently_assigned", assigned_to_email=CREW, deleted_at=""))
        d.add(models.Item(id="i2", name="Gone", status="permanently_assigned", assigned_to_email=CREW,
                          deleted_at=iso()))
        d.add(models.Workflow(id="w1", name="Welcome", owner_email=CREW, status="active", company_id=A,
                              created_at=iso(), updated_at=iso()))
        d.add(models.Workflow(id="w2", name="Draft", owner_email=CREW, status="draft", company_id=A,
                              created_at=iso(), updated_at=iso()))
        d.add(models.NexusGroup(id="g1", name="Site Keys", is_job_role=0, company_id=A))
        d.add(models.NexusGroup(id="g2", name="Site Lead", is_job_role=1, company_id=A))
        d.add(models.NexusGroupMember(group_id="g1", email=CREW, added_by=ADMIN, added_at=iso()))
        d.add(models.NexusGroupMember(group_id="g2", email=CREW, added_by=ADMIN, added_at=iso()))
        d.add(self.job("pb2", "Job B Two", B, managers=[MGR_B], workers=[CREW]))
        d.add(self.job("pdone", "Old Job", A, managers=[MGR_A], workers=[CREW], status="complete"))
        d.commit()

    def test_each_module_says_what_it_handed_them(self):
        rows = self.rows(CREW, ADMIN)
        self.assertEqual(rows["tickets"]["count"], 1)            # assigned and open; never an Ask HR ticket
        self.assertEqual(rows["tickets"]["words"], "1 open ticket assigned to them")
        self.assertEqual(rows["items"]["count"], 1)              # a deleted item is not held
        self.assertEqual(rows["workflows"]["count"], 1)          # a draft runs as nobody
        self.assertEqual([i["title"] for i in rows["groups"]["items"]], ["Site Keys", "Site Lead"])
        self.assertEqual([i["detail"] for i in rows["groups"]["items"]], ["Access Group", "Job Role"])
        self.assertEqual(rows["jobs"]["count"], 2)               # a finished job is not held
        self.assertEqual(sorted(i["ref"] for i in rows["jobs"]["items"]), ["job:pa", "job:pb2"])
        self.assertNotIn("reports", rows)                        # nothing held = no row
        for row in rows.values():
            self.assertTrue(row["words"] and row["label"])

    def test_a_job_behind_the_wall_is_counted_and_not_named(self):
        rows = self.rows(CREW, MGR_A)
        self.assertEqual(rows["jobs"]["count"], 2)
        self.assertEqual([i["title"] for i in rows["jobs"]["items"]], ["Job A"])

    def test_a_manager_who_has_reports_and_a_page(self):
        self.db.add(models.KbDocument(id="k1", title="Gate Codes", owner_email=MGR_A, status="approved",
                                      created_at=iso(), updated_at=iso()))
        self.db.commit()
        rows = self.rows(MGR_A, ADMIN)
        self.assertEqual([i["ref"] for i in rows["reports"]["items"]], [f"person:e-{CREW}"])
        self.assertEqual(rows["pages"]["count"], 1)

    def test_an_asset_names_its_manager_and_a_private_one_is_not_there(self):
        self.db.add(models.PropertyAsset(id="gst", name="Greens Storage Temecula", asset_type="Self Storage",
                                         manager="Crew Person", payload={"name": "Greens Storage Temecula"}))
        self.db.add(models.PropertyAsset(id="hid", name="Quiet Parcel", asset_type="Land", manager="Crew Person",
                                         payload={"name": "Quiet Parcel", "private": True}))
        self.db.add(models.PropertyAsset(id="oth", name="Other Place", asset_type="Self Storage",
                                         manager="Somebody Else", payload={"name": "Other Place"}))
        self.db.commit()
        rows = self.rows(CREW, ADMIN)
        self.assertEqual(rows["properties"]["count"], 2)         # a Super Administrator sees the private one
        rows = self.rows(CREW, MGR_A)
        self.assertEqual(rows["properties"]["count"], 1)
        self.assertEqual(rows["properties"]["items"], [])        # no Asset Management = a count, no names

    def test_a_source_that_fails_is_named_and_the_rest_still_read(self):
        src = next(s for s in person_holds.SOURCES if s.key == "tickets")
        i = person_holds.SOURCES.index(src)

        def boom(db, emp, reader):
            raise RuntimeError("no")
        person_holds.SOURCES[i] = person_holds.Source(src.key, src.label, boom)
        try:
            self.as_(ADMIN)
            out = self.client.get(f"/person-holds/e-{CREW}").json()
        finally:
            person_holds.SOURCES[i] = src
        self.assertEqual(out["errors"], [{"source": "tickets", "label": "Tickets"}])
        self.assertIn("jobs", [r["key"] for r in out["rows"]])


class LeavingAccessGroups(WhatAPersonHolds):
    def members(self):
        self.db.expire_all()
        return sorted(m.group_id for m in self.db.query(models.NexusGroupMember)
                      .filter(models.NexusGroupMember.email == CREW).all())

    def test_reading_removes_nothing(self):
        self.assertTrue(self.rows(CREW, ADMIN)["groups"])
        self.assertEqual(self.members(), ["g1", "g2"])

    def test_an_administrator_removes_the_access_groups_and_a_job_role_stays(self):
        self.as_(ADMIN)
        self.assertTrue(self.client.get(f"/person-holds/e-{CREW}").json()["canLeaveGroups"])
        r = self.client.post(f"/person-holds/e-{CREW}/leave-groups")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["removed"], ["Site Keys"])
        self.assertEqual([k["name"] for k in r.json()["kept"]], ["Site Lead"])
        self.assertEqual(self.members(), ["g2"])

    def test_a_manager_and_the_person_themselves_cannot(self):
        self.as_(MGR_A)
        self.assertFalse(self.client.get(f"/person-holds/e-{CREW}").json()["canLeaveGroups"])
        self.assertEqual(self.client.post(f"/person-holds/e-{CREW}/leave-groups").status_code, 403)
        self.db.add(models.NexusGroupMember(group_id="g1", email=ADMIN, added_by=ADMIN, added_at=iso()))
        self.db.commit()
        self.as_(ADMIN)
        self.assertEqual(self.client.post(f"/person-holds/e-{ADMIN}/leave-groups").status_code, 400)
        self.assertEqual(self.members(), ["g1", "g2"])


class AwayOverADate(Base):
    def setUp(self):
        super().setUp()
        d = self.db
        d.add(models.TimeOffRequest(id="o1", employee_email=CREW, type="sick", note="Surgery", status="approved",
                                    start_date="2026-12-08", end_date="2026-12-12", confidential=1))
        d.add(models.TimeOffRequest(id="o2", employee_email=CREW2, type="vacation", status="pending",
                                    start_date="2026-12-08", end_date="2026-12-12"))
        d.add(models.TimeOffRequest(id="o3", employee_email=OUTSIDER, type="personal", status="approved",
                                    start_date="2026-12-09", end_date="2026-12-09", start_time="09:00", end_time="11:00"))
        d.commit()

    def test_it_says_the_dates_and_nothing_else(self):
        self.as_(MGR_A)
        r = self.client.get(f"/person-holds/away?emails={CREW},{CREW2},{OUTSIDER}&on=2026-12-09")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"away": {CREW: {"from": "2026-12-08", "to": "2026-12-12"}}})
        self.assertEqual(self.client.get(f"/person-holds/away?emails={CREW}&on=2026-12-13").json(), {"away": {}})
        self.assertEqual(self.client.get(f"/person-holds/away?emails={CREW}&on=tomorrow").json(), {"away": {}})
