"""A job and its property, closer (Neil, 12/04/2026, plan
https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round One;
construction_property.py).

Pins:
  * a job made on a property with no jobsite of its own stands at the
    property's address and map point; one that names its own jobsite keeps it;
  * linking a property on Edit Job fills an EMPTY jobsite only;
  * units, square feet and the ledger entity are never copied - they are
    offered through GET /construction/properties/{id}/facts, which a person
    who may not see the property gets a 404 from;
  * the property's Activity Log gets one "Construction" line when a job is
    made on it or linked to it, when its Target Finish moves (with the reason,
    US dates) and when it is closed out - never the property row itself;
  * Round Two item 6: a job's permits ARE the property's permit list - its
    own cx- rows, written by anyone on the job (no Asset Management grant
    needed, Neil 12/04/2026) through Asset Management's save in a narrow mode
    that refuses any other field or row;
  * Round Two item 5: a project job OFFERS its property's stage move (start:
    an early stage -> Construction; close out: Construction -> Lease-Up, a
    Stabilized sub-status -> Stabilized) to a job manager with Asset
    Management's edit grant - never a work order, never by itself; Move It
    goes through Asset Management's own save with the row's _rev and a
    "Property" log line (its Undo works); Not Now holds for that move only.

Run: python -m pytest test_construction_property.py -q
"""
import os
import tempfile
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

import auth                            # noqa: E402
import construction_property as cp    # noqa: E402
import models                          # noqa: E402
from construction_jobs_testkit import ADMIN, CREW, MGR_A, MGR_A2, JobsBase  # noqa: E402

PROP = {"name": "Greens Austin", "address": "1200 E Parmer Ln", "city": "Austin", "state": "TX", "zip": "78753",
        "geo": {"lat": 30.4122, "lng": -97.6618, "source": "link"}, "unitsTotal": "1,204", "gsf": 98500,
        "nrsf": 81000, "entityCode": "67000"}


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        self.db.add(models.PropertyAsset(id="austin", name="Greens Austin", payload=dict(PROP), updated_at=""))
        self.db.add(models.PropertyAsset(id="secret", name="Hidden", payload={"name": "Hidden", "private": True}, updated_at=""))
        self.db.commit()
        self._geo = mock.patch("construction_weather.geocode", return_value=False)
        self._geo.start()

    def tearDown(self):
        self._geo.stop()
        super().tearDown()

    def logs(self, pid="austin"):
        self.db.expire_all()
        return [r.payload for r in self.db.query(models.PropertyActivityLog).filter(
            models.PropertyActivityLog.property_id == pid).all()]


class Facts(Base):
    def test_the_property_facts_read_its_fields(self):
        f = cp.facts(self.db.get(models.PropertyAsset, "austin"))
        self.assertEqual(f["address"], "1200 E Parmer Ln, Austin, TX 78753")
        self.assertEqual((f["latitude"], f["longitude"]), (30.4122, -97.6618))
        self.assertEqual((f["units"], f["squareFeet"], f["entityCode"]), (1204, 98500, "67000"))

    def test_units_add_the_unit_kinds_when_there_is_no_total(self):
        self.assertEqual(cp.units_of({"unitsClimate": 300, "unitsNonClimate": "212"}), 512)
        self.assertEqual(cp.square_feet_of({"nrsf": "81,000"}), 81000)
        self.assertEqual(cp.units_of({}), 0)

    def test_the_route_answers_a_manager_and_hides_a_private_property(self):
        self.as_(MGR_A)
        r = self.client.get("/construction/properties/austin/facts")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["entityCode"], "67000")
        self.assertEqual(self.client.get("/construction/properties/secret/facts").status_code, 404)
        self.assertEqual(self.client.get("/construction/properties/nope/facts").status_code, 404)


class Place(Base):
    def test_a_job_with_no_jobsite_stands_at_its_property(self):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects", json={"name": "Austin Phase 2", "property_id": "austin"})
        self.assertEqual(r.status_code, 201, r.text)
        p = self.fresh(models.ConstructionProject, r.json()["id"])
        self.assertEqual(p.address, "1200 E Parmer Ln, Austin, TX 78753")
        self.assertEqual((p.latitude, p.longitude), (30.4122, -97.6618))
        # Never copied: units, square feet and the entity stay the job's own.
        self.assertEqual((p.units or 0, p.square_feet or 0, p.intacct_entity or ""), (0, 0, ""))

    def test_a_job_that_names_its_own_jobsite_keeps_it(self):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects", json={"name": "Pad Site", "property_id": "austin",
                                                             "address": "1300 E Parmer Ln, Austin, TX"})
        p = self.fresh(models.ConstructionProject, r.json()["id"])
        self.assertEqual(p.address, "1300 E Parmer Ln, Austin, TX")
        self.assertEqual((p.latitude or 0.0, p.longitude or 0.0), (0.0, 0.0))

    def test_linking_a_property_fills_an_empty_jobsite_only(self):
        self.as_(MGR_A)
        r = self.client.patch("/construction/projects/pa", json={"property_id": "austin"})
        self.assertEqual(r.status_code, 200, r.text)
        p = self.fresh(models.ConstructionProject, "pa")
        self.assertEqual(p.address, "1200 E Parmer Ln, Austin, TX 78753")
        self.assertEqual(p.time_zone, "")      # a new point says its zone again
        self.db.add(self.job("pc", "Job C", "co-a", managers=[MGR_A], address="9 Elm St"))
        self.db.commit()
        self.client.patch("/construction/projects/pc", json={"property_id": "austin"})
        self.assertEqual(self.fresh(models.ConstructionProject, "pc").address, "9 Elm St")


class Activity(Base):
    def test_made_on_the_property_leaves_one_line(self):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects", json={"name": "Austin Phase 2", "property_id": "austin"})
        logs = self.logs()
        self.assertEqual(len(logs), 1)
        e = logs[0]
        self.assertEqual((e["section"], e["action"], e["item"], e["jobId"]), ("Construction", "added", "Job: Austin Phase 2", r.json()["id"]))
        self.assertEqual(e["propertyId"], "austin")
        self.assertTrue(e["user"])

    def test_a_job_with_no_property_leaves_nothing(self):
        self.as_(MGR_A)
        self.client.post("/construction/projects", json={"name": "Nowhere", "address": "1 Main St"})
        self.assertEqual(self.db.query(models.PropertyActivityLog).count(), 0)

    def test_target_moved_says_both_days_and_why(self):
        self.as_(MGR_A)
        self.client.patch("/construction/projects/pa", json={"property_id": "austin", "target_finish_on": "2027-03-01"})
        r = self.client.patch("/construction/projects/pa", json={"target_finish_on": "2027-04-15", "change_reason": "Rain"})
        self.assertEqual(r.status_code, 200, r.text)
        moved = [e for e in self.logs() if e["action"] == "edited"]
        self.assertEqual(len(moved), 1)
        self.assertEqual(moved[0]["changes"], [{"field": "Job Target Finish", "from": "03/01/2027", "to": "04/15/2027"}])
        self.assertEqual(moved[0]["reason"], "Rain")
        # The property row itself is never written.
        self.assertEqual(self.fresh(models.PropertyAsset, "austin").payload, PROP)

    def test_closed_out_leaves_one_line_once(self):
        self.as_(MGR_A)
        self.client.patch("/construction/projects/pa", json={"property_id": "austin"})
        self.as_(ADMIN)
        for _ in range(2):
            r = self.client.post("/construction/projects/pa/closeout", json={"write_back": False})
            self.assertEqual(r.status_code, 200, r.text)
        closed = [e for e in self.logs() if any(c["field"] == "Job Closed Out" for c in e.get("changes") or [])]
        self.assertEqual(len(closed), 1)

    def test_the_crew_cannot_link_and_writes_no_line(self):
        self.as_(CREW)
        r = self.client.patch("/construction/projects/pa", json={"property_id": "austin"})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.logs(), [])


class _OnTheProperty(Base):
    """The job on Greens Austin, MGR_A with Asset Management's edit grant."""

    def setUp(self):
        super().setUp()
        prop = self.db.get(models.PropertyAsset, "austin")
        prop.payload = {**PROP, "devStage": "Entitlement"}
        prop.updated_at = "2026-12-01T00:00:00+00:00"
        self.db.commit()
        self.fresh(models.ConstructionProject, "pa").property_id = "austin"
        self.db.commit()
        real = auth._module_level
        self._grant = mock.patch.object(auth, "_module_level", side_effect=lambda em, mod, db: (
            3 if (em, mod) == (MGR_A, "property-asset") else real(em, mod, db)))
        self._grant.start()

    def tearDown(self):
        self._grant.stop()
        super().tearDown()


class Stage(_OnTheProperty):
    def offer(self):
        r = self.client.get("/construction/projects/pa/property-stage")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["offer"]

    def test_an_active_job_offers_construction_and_moves_it_on_yes(self):
        self.as_(MGR_A)
        o = self.offer()
        self.assertEqual((o["stage"], o["suggest"]), ("Entitlement", "Construction"))
        r = self.client.post("/construction/projects/pa/property-stage",
                             json={"action": "move", "suggest": "Construction", "stage": "Entitlement"})
        self.assertEqual(r.status_code, 200, r.text)
        prop = self.fresh(models.PropertyAsset, "austin")
        self.assertEqual(prop.payload["devStage"], "Construction")
        self.assertEqual(prop.payload["unitsTotal"], "1,204")        # the rest of the row untouched
        line = [e for e in self.logs() if e["section"] == "Property"]
        self.assertEqual(len(line), 1)
        self.assertEqual(line[0]["changes"], [{"field": "Development Stage", "from": "Entitlement", "to": "Construction"}])
        self.assertIn("Job A", line[0]["reason"])
        self.assertIsNone(self.offer())

    def test_not_now_holds_for_that_move_only(self):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/property-stage",
                             json={"action": "decline", "suggest": "Construction", "stage": "Entitlement"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIsNone(self.offer())
        self.assertEqual(self.fresh(models.PropertyAsset, "austin").payload["devStage"], "Entitlement")
        prop = self.fresh(models.PropertyAsset, "austin")
        prop.payload = {**prop.payload, "devStage": "Construction Drawings"}
        self.db.commit()
        self.assertEqual(self.offer()["stage"], "Construction Drawings")

    def test_close_out_offers_the_next_stage(self):
        prop = self.fresh(models.PropertyAsset, "austin")
        prop.payload = {**prop.payload, "devStage": "Construction"}
        self.db.commit()
        job = self.fresh(models.ConstructionProject, "pa")
        job.closeout = {"closedOutAt": "2026-12-04T00:00:00+00:00"}
        job.status = "complete"
        self.db.commit()
        self.as_(MGR_A)
        self.assertEqual(self.offer()["suggest"], "Lease-Up")
        prop = self.fresh(models.PropertyAsset, "austin")
        prop.payload = {**prop.payload, "devStage": "Stabilized - Expansion"}
        self.db.commit()
        self.assertEqual(self.offer()["suggest"], "Stabilized")

    def test_never_for_a_work_order_or_without_the_asset_grant(self):
        self.as_(MGR_A2)
        job = self.fresh(models.ConstructionProject, "pa")
        job.manager_emails = list(job.manager_emails or []) + [MGR_A2]
        self.db.commit()
        self.assertIsNone(self.offer())                 # a manager with no Asset Management edit grant
        r = self.client.post("/construction/projects/pa/property-stage",
                             json={"action": "move", "suggest": "Construction", "stage": "Entitlement"})
        self.assertEqual(r.status_code, 403)
        self.as_(MGR_A)
        job = self.fresh(models.ConstructionProject, "pa")
        job.job_type = "work_order"
        self.db.commit()
        self.assertIsNone(self.offer())

    def test_a_stale_screen_or_a_newer_row_is_refused(self):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/property-stage",
                             json={"action": "move", "suggest": "Construction", "stage": "In Escrow"})
        self.assertEqual(r.status_code, 409)
        self.assertEqual(self.fresh(models.PropertyAsset, "austin").payload["devStage"], "Entitlement")


class Permits(Base):
    """Round Two item 6: a job's permits ARE the property's permit list."""

    def setUp(self):
        super().setUp()
        prop = self.db.get(models.PropertyAsset, "austin")
        prop.payload = {**PROP, "permits": [
            {"id": "own-1", "propertyId": "austin", "Permit / Approval": "Rezoning", "Permit #": "Z-1",
             "Agency": "City of Austin", "Status": "Approved", "Ball in Court": "Theirs"}]}
        prop.updated_at = "2026-12-01T00:00:00+00:00"
        self.db.commit()
        self.fresh(models.ConstructionProject, "pa").property_id = "austin"
        self.db.commit()
        real = auth._module_level
        self._grant = mock.patch.object(auth, "_module_level", side_effect=lambda em, mod, db: (
            3 if (em, mod) == (MGR_A, "property-asset") else real(em, mod, db)))
        self._grant.start()

    def tearDown(self):
        self._grant.stop()
        super().tearDown()

    def permits(self):
        return self.fresh(models.PropertyAsset, "austin").payload.get("permits") or []

    def add(self, **kw):
        body = {"kind": "permit", "title": "Building", "number": "BP-2026-114", "ahj": "City of Austin",
                "date_on": "2026-11-02", "end_on": "2027-11-02", **kw}
        r = self.client.post("/construction/projects/pa/closeout/records", json=body)
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()

    def test_a_job_permit_lands_on_the_property_list_in_its_own_columns(self):
        self.as_(MGR_A)
        rec = self.add()
        self.assertEqual(rec["written"]["permitList"]["id"], f"cx-{rec['id']}")
        rows = self.permits()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["Ball in Court"], "Theirs")              # the property's own row untouched
        mine = rows[1]
        self.assertEqual(mine["id"], f"cx-{rec['id']}")
        # The list's own column names win; the one it has none for gets the default.
        self.assertEqual((mine["Permit / Approval"], mine["Permit #"], mine["Agency"], mine["Status"]),
                         ("Building", "BP-2026-114", "City of Austin", "Issued"))
        self.assertEqual(mine["Permit Expiration Date"], "11/02/2027")
        line = [e for e in self.logs() if e["section"] == "Permit"]
        self.assertEqual((len(line), line[0]["action"]), (1, "added"))

    def test_a_change_updates_its_row_and_keeps_the_property_columns(self):
        self.as_(MGR_A)
        rec = self.add()
        prop = self.fresh(models.PropertyAsset, "austin")
        rows = [dict(x) for x in prop.payload["permits"]]
        rows[1]["Ball in Court"] = "Ours"                                   # set in Asset Management
        prop.payload = {**prop.payload, "permits": rows}
        self.db.commit()
        r = self.client.patch(f"/construction/closeout/records/{rec['id']}", json={"result": "passed"})
        self.assertEqual(r.status_code, 200, r.text)
        mine = self.permits()[1]
        self.assertEqual((mine["Status"], mine["Ball in Court"]), ("Finaled", "Ours"))
        self.assertEqual(len(self.permits()), 2)

    def test_taking_it_off_the_job_takes_its_row_off(self):
        self.as_(MGR_A)
        rec = self.add()
        self.assertEqual(self.client.delete(f"/construction/closeout/records/{rec['id']}").status_code, 204)
        self.assertEqual([x["id"] for x in self.permits()], ["own-1"])

    def test_the_crew_adds_and_edits_permits_without_the_asset_grant(self):
        # Neil, 12/04/2026: "Construction should be able to add and edit permits".
        self.as_(CREW)
        rec = self.add()
        self.assertEqual(rec["written"]["permitList"]["id"], f"cx-{rec['id']}")
        r = self.client.patch(f"/construction/closeout/records/{rec['id']}", json={"result": "failed"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.permits()[1]["Status"], "Failed")
        line = [e for e in self.logs() if e["section"] == "Permit"]
        self.assertEqual([e["action"] for e in line], ["added", "edited"])
        # ...but nothing else on the property, through the same narrow save.
        from routers import property_assets as pa
        prop = self.fresh(models.PropertyAsset, "austin")
        crew = {"email": CREW, "level": 1}
        for bad in ({**prop.payload, "devStage": "Construction"},
                    {**prop.payload, "permits": [{**prop.payload["permits"][0], "Status": "Denied"}, prop.payload["permits"][1]]}):
            ch = pa.Changes(properties=pa.RowOps(upsert=[{**bad, "id": "austin", "_rev": prop.updated_at}]))
            with self.assertRaises(pa.HTTPException):
                pa.post_job_records(ch, self.db, crew, "austin", {f"cx-{rec['id']}"})
        self.assertEqual(self.permits()[0]["Status"], "Approved")

    def test_a_failed_inspection_offers_a_task_kept_on_the_record_and_read_from_tasks(self):
        job = self.fresh(models.ConstructionProject, "pa")
        job.task_project_id = "tp-pa"
        self.db.add(models.Task(id="t-reinspect", title="Schedule the re-inspection: Footing", project_id="tp-pa",
                                deleted_at=""))
        self.db.add(models.Task(id="t-other", title="Elsewhere", project_id="tp-other", deleted_at=""))
        self.db.commit()
        self.as_(CREW)
        rec = self.add(kind="inspection", title="Footing", number="", result="pending")
        self.assertFalse(rec["waitingOnUs"])
        r = self.client.patch(f"/construction/closeout/records/{rec['id']}", json={"result": "failed"})
        self.assertTrue(r.json()["waitingOnUs"])
        # Only a task in this job's own schedule.
        bad = self.client.post(f"/construction/closeout/records/{rec['id']}/follow-task", json={"task_id": "t-other"})
        self.assertEqual(bad.status_code, 422)
        ok = self.client.post(f"/construction/closeout/records/{rec['id']}/follow-task", json={"task_id": "t-reinspect"})
        self.assertEqual(ok.status_code, 200, ok.text)
        row = next(x for x in self.client.get("/construction/projects/pa/closeout").json()["records"] if x["id"] == rec["id"])
        self.assertEqual(row["followTask"], {"id": "t-reinspect", "title": "Schedule the re-inspection: Footing",
                                             "completed": False})
        self.fresh(models.Task, "t-reinspect").completed = True
        self.db.commit()
        row = next(x for x in self.client.get("/construction/projects/pa/closeout").json()["records"] if x["id"] == rec["id"])
        self.assertTrue(row["followTask"]["completed"])

    def test_an_inspection_goes_to_the_property_inspections_not_the_permit_list(self):
        self.as_(CREW)
        r = self.client.post("/construction/projects/pa/closeout/records",
                             json={"kind": "inspection", "title": "Footing", "ahj": "City of Austin", "due_on": "2026-12-10"})
        self.assertEqual(r.status_code, 201, r.text)
        rec = r.json()
        self.assertEqual(len(self.permits()), 1)
        row = self.fresh(models.PropertyRecord, f"cx-{rec['id']}")
        self.assertEqual((row.collection, row.property_id, row.payload["type"], row.payload["nextDue"]),
                         ("inspections", "austin", "Footing", "2026-12-10"))
        self.client.patch(f"/construction/closeout/records/{rec['id']}", json={"result": "passed", "date_on": "2026-12-10"})
        row = self.fresh(models.PropertyRecord, f"cx-{rec['id']}")
        self.assertEqual(row.payload["lastCompleted"], "2026-12-10")
        self.assertIn("Result: Passed", row.payload["notes"])
        self.assertEqual(self.client.delete(f"/construction/closeout/records/{rec['id']}").status_code, 204)
        self.assertIsNone(self.fresh(models.PropertyRecord, f"cx-{rec['id']}"))

    def test_closeout_finds_them_already_there(self):
        self.as_(CREW)
        insp = self.client.post("/construction/projects/pa/closeout/records",
                                json={"kind": "inspection", "title": "Final", "due_on": "2026-12-10"}).json()
        perm = self.add()
        self.as_(ADMIN)
        r = self.client.post("/construction/projects/pa/closeout", json={})
        self.assertEqual(r.status_code, 200, r.text)
        marks = {x["id"]: x["written"]["asset"] for x in r.json()["records"]}
        self.assertTrue(marks[insp["id"]]["already"])
        self.assertEqual((marks[perm["id"]]["collection"], marks[perm["id"]]["already"]), ("permits", True))
        # A permit's list row is not filed a second time as a document.
        self.assertIsNone(self.fresh(models.PropertyRecord, f"cx-{perm['id']}"))

    def temecula(self):
        """The list as GS Temecula had it on 12/27/2026: the property's own row
        beside the one the job added, the county in Agency Contact."""
        self.as_(CREW)
        rec = self.add(title="South Patio", number="BPT1900678", ahj="County of Riverside", date_on="2021-12-14",
                       end_on="2027-02-02", notes="Footing corrections - applied for extension")
        own = {"Permit No": "BPT1900678", "Permit / Approval Type": "South Patio", "Agency Contact": "TLMA- (951) 955-3200",
               "Jurisdiction / Agency": "County of Riverside", "Permit Status": "Issued", "Notes": "Requested extension",
               "Permit Issuance Date": "2021-12-14 00:00:00", "Permit Expiration Date": "2026-06-22 00:00:00"}
        prop = self.fresh(models.PropertyAsset, "austin")
        cx = {"id": f"cx-{rec['id']}", "propertyId": "austin", "Permit No": "BPT1900678", "Permit / Approval Type": "South Patio",
              "Agency Contact": "County of Riverside", "Permit Status": "Issued", "Permit Expiration Date": "02/02/2027"}
        prop.payload = {**prop.payload, "permits": [prop.payload["permits"][0], own, cx]}
        self.db.commit()
        return rec, own

    def test_doubled_permits_are_merged_once_and_nothing_is_lost(self):
        import construction_permits as cp
        rec, _own = self.temecula()
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == cp.MERGED_MARK).delete()
        self.db.commit()
        self.assertEqual(cp.merge_doubled_once(self.db), 1)
        self.assertIsNone(cp.merge_doubled_once(self.db))
        rows = self.permits()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["id"], "own-1")
        m = rows[1]
        self.assertEqual((m["id"], m["Permit Expiration Date"], m["Agency Contact"], m["Jurisdiction / Agency"], m["Permit Issuance Date"]),
                         (f"cx-{rec['id']}", "02/02/2027", "TLMA- (951) 955-3200", "County of Riverside", "2021-12-14 00:00:00"))
        self.assertEqual(m["Notes"], "Requested extension; Footing corrections - applied for extension")
        line = next(e for e in self.logs() if e["id"] == f"cxmerge-{rec['id']}")
        self.assertIn({"field": "Permit Expiration Date", "from": "2026-06-22 00:00:00", "to": "02/02/2027"}, line["changes"])
        # A later save still changes the one row, and taking it off the job hands it back.
        self.as_(CREW)
        self.client.patch(f"/construction/closeout/records/{rec['id']}", json={"result": "passed"})
        self.assertEqual((len(self.permits()), self.permits()[1]["Permit Status"]), (2, "Finaled"))
        self.assertEqual(self.client.delete(f"/construction/closeout/records/{rec['id']}").status_code, 204)
        back = self.permits()[1]
        self.assertNotIn("id", back)
        self.assertEqual(back["Agency Contact"], "TLMA- (951) 955-3200")

    def test_a_permit_already_there_says_so_instead_of_going_on_twice(self):
        """Neil, 12/27/2026: "if it's the same it should say this already exists"."""
        self.as_(MGR_A)
        add = lambda **kw: self.client.post("/construction/projects/pa/closeout/records", json={"kind": "permit", **kw})   # noqa: E731
        first = add(number="B-77 01", title="South Patio", end_on="2027-02-02")
        self.assertEqual(first.status_code, 201, first.text)
        again = add(number="b7701", title="Patio")
        self.assertEqual(again.status_code, 409)
        self.assertIn("already on this job: South Patio", again.json()["detail"])
        self.assertIn("02/02/2027", again.json()["detail"])
        # The property's own permit is used, never doubled; words are not a number.
        self.assertEqual(add(number="Z-1", title="Rezoning").status_code, 201)
        self.assertEqual([add(number="N/A", title=t).status_code for t in ("One", "Two")], [201, 201])
        rows = self.fresh(models.PropertyAsset, "austin").payload["permits"]
        self.assertEqual(sum(1 for r in rows if "Z-1" in r.values()), 1)
        # Renumbered onto one that exists: refused; its own number again: fine.
        third = add(number="C-3", title="Fence").json()["id"]
        patch = lambda n: self.client.patch(f"/construction/closeout/records/{third}", json={"number": n}).status_code   # noqa: E731
        self.assertEqual((patch("B7701"), patch("c3"), patch("C-4")), (409, 200, 200))

    def test_asset_management_refuses_a_second_row_for_one_permit(self):
        from routers import property_assets as pa
        prop = self.db.get(models.PropertyAsset, "austin")
        user = {"email": MGR_A, "role": "owner", "level": 5}

        def save(permits):
            p = self.fresh(models.PropertyAsset, "austin")
            return pa._apply_changes(pa.Changes(properties=pa.RowOps(
                upsert=[{**p.payload, "id": "austin", "permits": permits, "_rev": p.updated_at or None}])), self.db, user)
        own = list(prop.payload["permits"])
        out = save([*own, {"Permit #": "z 1", "Permit / Approval": "Again"}])
        self.assertEqual([(r["id"], r["status"]) for r in out["refused"]], [("austin", 422)])
        self.assertIn("already on this property", out["refused"][0]["message"])
        self.assertEqual(len(self.fresh(models.PropertyAsset, "austin").payload["permits"]), len(own))
        self.assertFalse(save([*own, {"Permit #": "Z-2"}])["refused"])
        # A list that already holds a double can still be saved and mended.
        self.assertEqual(__import__("construction_permits").newly_doubled([{"Permit No": "A1"}] * 2, [{"Permit No": "A1", "Notes": "x"}] * 2), "")

    def test_adding_a_permit_the_property_already_lists_never_makes_a_second_row(self):
        self.as_(CREW)
        got = self.client.get("/construction/projects/pa/closeout").json()["propertyPermits"]
        self.assertEqual([(x["number"], x["title"], x["ahj"], x["status"]) for x in got], [("Z-1", "Rezoning", "City of Austin", "Approved")])
        rec = self.add(title="Rezoning", number="z 1", end_on="")
        rows = self.permits()
        self.assertEqual((len(rows), rows[0]["id"], rows[0]["Ball in Court"]), (1, f"cx-{rec['id']}", "Theirs"))
        self.assertEqual(self.client.get("/construction/projects/pa/closeout").json()["propertyPermits"], [])
        self.assertEqual(self.client.delete(f"/construction/closeout/records/{rec['id']}").status_code, 204)
        self.assertEqual([x["id"] for x in self.permits()], ["own-1"])

    def test_the_county_never_lands_in_agency_contact(self):
        cols = __import__("construction_permits").columns([{"Agency Contact": "x", "Jurisdiction / Agency": "y"}])
        self.assertEqual(cols["agency"], "Jurisdiction / Agency")

    def test_the_columns_rule(self):
        cols = __import__("construction_permits").columns([{"Permit Type": "x", "Permit No.": "", "Expires": ""}])
        self.assertEqual((cols["type"], cols["number"], cols["expiration"], cols["status"]),
                         ("Permit Type", "Permit No.", "Expires", "Permit Status"))


class Schedules(Base):
    """Round Two, Tickets: closeout offers a preventive schedule for a
    warranty or a document - the property's own form, its own rule for who."""

    def setUp(self):
        super().setUp()
        self.fresh(models.ConstructionProject, "pa").property_id = "austin"
        self.db.add(models.ConstructionCloseoutRecord(id="cr-gate", project_id="pa", kind="warranty", title="Gate operator",
                                                      vendor="LiftMaster", end_on="2099-01-01", written={}, deleted_at="",
                                                      created_at="2026-12-01", modified_at="2026-12-01"))
        self.db.add(models.ConstructionCloseoutRecord(id="cr-insp", project_id="pa", kind="inspection", title="Final",
                                                      written={}, deleted_at="", created_at="2026-12-01", modified_at="2026-12-01"))
        for sid, prop in (("svc-1", "austin"), ("svc-other", "secret")):
            from sqlalchemy import null
            self.db.add(models.PropertyMaintenanceService(id=sid, property_asset_id=prop, parent_ticket_id=null(), kind="calendar",
                                                          template={"subject": "Gate operator service"}, next_due="2027-03-01",
                                                          recurrence_unit="month", recurrence_every=6, active=1))
        self.db.commit()

    def test_only_the_property_keepers_are_offered_and_the_schedule_stays_on_the_record(self):
        self.as_(CREW)
        self.assertFalse(self.client.get("/construction/projects/pa/closeout").json()["canSchedule"])
        self.as_(ADMIN)
        self.assertTrue(self.client.get("/construction/projects/pa/closeout").json()["canSchedule"])
        url = "/construction/closeout/records/{}/schedule"
        self.assertEqual(self.client.post(url.format("cr-insp"), json={"service_id": "svc-1"}).status_code, 422)
        self.assertEqual(self.client.post(url.format("cr-gate"), json={"service_id": "svc-other"}).status_code, 422)
        self.assertEqual(self.client.post(url.format("cr-gate"), json={"service_id": "svc-1"}).status_code, 200)
        row = next(x for x in self.client.get("/construction/projects/pa/closeout").json()["records"] if x["id"] == "cr-gate")
        self.assertEqual((row["schedule"]["id"], row["schedule"]["subject"], row["schedule"]["active"]),
                         ("svc-1", "Gate operator service", True))
        self.assertTrue(row["schedule"]["label"])


class NewFacts(_OnTheProperty):
    """Plan item 9: a closed-out project offers its property's new units and
    building area - a form, saved through Asset Management as the person."""

    def setUp(self):
        super().setUp()
        job = self.fresh(models.ConstructionProject, "pa")
        job.units, job.square_feet = 108, 12000
        self.db.commit()

    def facts(self):
        r = self.client.get("/construction/projects/pa/property-facts")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["offer"]

    def close(self):
        job = self.fresh(models.ConstructionProject, "pa")
        job.closeout = {"closedOutAt": "2026-12-04T00:00:00+00:00"}
        job.status = "complete"
        self.db.commit()

    def test_only_after_close_out_and_an_addition_adds_up(self):
        self.as_(MGR_A)
        self.assertIsNone(self.facts())
        self.close()
        o = self.facts()
        self.assertEqual(o["units"], {"now": 1204, "job": 108, "suggest": 1312, "how": "1,204 plus the job's 108"})
        self.assertEqual(o["squareFeet"]["suggest"], 98500 + 12000)

    def test_save_writes_what_the_person_typed_in_the_fields_own_form(self):
        self.close()
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/property-facts",
                             json={"action": "save", "units": 1300, "square_feet": 110500})
        self.assertEqual(r.status_code, 200, r.text)
        pay = self.fresh(models.PropertyAsset, "austin").payload
        self.assertEqual((pay["unitsTotal"], pay["gsf"]), ("1,300", 110500))     # a text field stays text
        self.assertEqual(pay["devStage"], "Entitlement")                          # nothing else moved
        line = [e for e in self.logs() if e["section"] == "Property"][0]
        self.assertEqual(line["changes"], [{"field": "Total Units", "from": "1,204", "to": "1,300"},
                                           {"field": "GSF", "from": "98500", "to": "110500"}])
        self.assertIsNone(self.facts())

    def test_not_now_and_the_grant(self):
        self.close()
        self.as_(MGR_A2)
        job = self.fresh(models.ConstructionProject, "pa")
        job.manager_emails = list(job.manager_emails or []) + [MGR_A2]
        self.db.commit()
        self.assertIsNone(self.facts())
        self.assertEqual(self.client.post("/construction/projects/pa/property-facts",
                                          json={"action": "save", "units": 5}).status_code, 403)
        self.as_(MGR_A)
        self.assertEqual(self.client.post("/construction/projects/pa/property-facts", json={"action": "decline"}).status_code, 200)
        self.assertIsNone(self.facts())
        self.assertEqual(self.fresh(models.PropertyAsset, "austin").payload["unitsTotal"], "1,204")


class PropertySubs(Base):
    """The property's Vendors shows the subs from its jobs (12/04/2026) -
    read only, one row per VENDORID, only jobs the caller may read, the
    papers' state by vendor_compliance's one rule."""

    def setUp(self):
        super().setUp()
        for pid in ("pa", "pb"):
            self.db.get(models.ConstructionProject, pid).property_id = "austin"
        L = models.ConstructionJobLink
        self.db.query(models.VendorCompliance).delete()
        self.db.add_all([
            L(id="l1", project_id="pa", kind="sub", ref_id="V100", note="Electrical", created_at="2026-11-01T00:00:00Z", ended_at=""),
            L(id="l2", project_id="pa", kind="sub", ref_id="V200", note="Paving", created_at="2026-10-01T00:00:00Z",
              ended_at="2026-10-20T00:00:00Z"),
            L(id="l3", project_id="pb", kind="sub", ref_id="V300", note="Roofing", created_at="2026-11-02T00:00:00Z", ended_at=""),
            models.VendorCompliance(vendor_id="V100", vendor_name="Bright Electric", coi_expires_on="2020-01-01"),
        ])
        self.db.commit()

    def tearDown(self):
        self.db.query(models.ConstructionJobLink).delete()
        self.db.query(models.VendorCompliance).delete()
        self.db.commit()
        super().tearDown()

    def test_subs_on_the_jobs_here_the_caller_may_read(self):
        self.as_(MGR_A)
        r = self.client.get("/construction/properties/austin/subs")
        self.assertEqual(r.status_code, 200, r.text)
        subs = r.json()["subs"]
        self.assertEqual([s["vendorId"] for s in subs], ["V100", "V200"])   # Job B is not MGR_A's
        bright, paving = subs
        self.assertEqual(bright["name"], "Bright Electric")
        self.assertEqual(bright["trades"], ["Electrical"])
        self.assertEqual(bright["compliance"]["state"], "expired")
        self.assertTrue(bright["jobs"][0]["onJob"])
        self.assertEqual(paving["compliance"]["state"], "missing")
        self.assertFalse(paving["jobs"][0]["onJob"])
        self.as_(ADMIN)
        self.assertEqual(len(self.client.get("/construction/properties/austin/subs").json()["subs"]), 3)

    def test_a_property_the_caller_may_not_see_is_404(self):
        self.as_(ADMIN)
        self.assertEqual(self.client.get("/construction/properties/nope/subs").status_code, 404)
        self.as_(CREW)
        self.assertEqual(self.client.get("/construction/properties/secret/subs").status_code, 404)
