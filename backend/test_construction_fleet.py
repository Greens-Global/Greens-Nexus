"""Heavy equipment and vehicles on a job (Neil, 12/04/2026, plan
https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round Two item 7;
construction_fleet.py).

Pins:
  * a job manager puts a Fleet asset on the job, one live job per machine
    (moving it ends the old link); the crew cannot;
  * the crew logs the meter from the job and it becomes the asset's own
    reading - equipment's Hour Meter, a vehicle's Odometer Log row - with a
    line on the asset's Activity Log, through Asset Management's narrow job
    mode, which refuses anything else on the asset;
  * the machine's open tickets show beside it (equipment down); its own page
    lists the job it is on; a machine taken off takes no more readings.

Run: python -m pytest test_construction_fleet.py -q
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

import maintenance_services                                       # noqa: E402
import models                                                     # noqa: E402
from construction_jobs_testkit import CREW, MGR_A, JobsBase       # noqa: E402
from routers import property_assets as pa                         # noqa: E402


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        self.db.add(models.PropertyAsset(id="exc3", name="Excavator 3", asset_type="Heavy Equipment",
                                         payload={"name": "Excavator 3", "assetType": "Heavy Equipment", "hours": 1200,
                                                  "serial": "CAT-1"}, updated_at="2026-11-01T00:00:00+00:00"))
        self.db.add(models.PropertyAsset(id="truck1", name="Truck 1", asset_type="Vehicle",
                                         payload={"name": "Truck 1", "assetType": "Vehicle"}, updated_at=""))
        self.db.add(models.PropertyAsset(id="austin", name="Greens Austin", payload={"name": "Greens Austin"}, updated_at=""))
        self.db.commit()

    def put_on(self, asset="exc3", job="pa"):
        self.as_(MGR_A)
        r = self.client.post(f"/construction/projects/{job}/fleet", json={"asset_id": asset})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["linkId"]

    def logs(self, pid):
        self.db.expire_all()
        return [r.payload for r in self.db.query(models.PropertyActivityLog).filter(
            models.PropertyActivityLog.property_id == pid).all()]


class Linking(Base):
    def test_a_manager_puts_it_on_and_the_crew_cannot(self):
        self.as_(CREW)
        self.assertEqual(self.client.post("/construction/projects/pa/fleet", json={"asset_id": "exc3"}).status_code, 403)
        self.put_on()
        eq = self.client.get("/construction/projects/pa/equipment").json()
        self.assertEqual([f["name"] for f in eq["fleet"]], ["Excavator 3"])
        self.assertEqual((eq["fleet"][0]["meter"], eq["fleet"][0]["reading"]), ("hours", 1200))
        self.assertEqual([c["assetId"] for c in eq["fleetCandidates"]], ["truck1"])   # never a property
        self.as_(CREW)
        self.assertEqual(self.client.get("/construction/projects/pa/equipment").json()["fleetCandidates"], [])

    def test_its_own_page_lists_the_job(self):
        self.put_on()
        jobs = self.client.get("/construction/properties/exc3/jobs").json()
        self.assertEqual([j["id"] for j in jobs["open"]], ["pa"])

    def test_one_live_job_per_machine(self):
        first = self.put_on()
        job = self.fresh(models.ConstructionProject, "pa")
        self.db.add(self.job("pc", "Job C", job.company_id, managers=[MGR_A]))
        self.db.commit()
        self.put_on(job="pc")
        self.assertTrue(self.fresh(models.ConstructionJobLink, first).ended_at)


class Readings(Base):
    def test_the_crew_logs_hours_and_it_is_the_asset_reading(self):
        lk = self.put_on()
        self.as_(CREW)
        r = self.client.post(f"/construction/fleet-links/{lk}/reading", json={"value": 1262.5})
        self.assertEqual(r.status_code, 200, r.text)
        a = self.fresh(models.PropertyAsset, "exc3")
        self.assertEqual(a.payload["hours"], 1262.5)
        self.assertEqual(a.payload["serial"], "CAT-1")                    # nothing else on the asset
        self.assertEqual(maintenance_services.asset_reading(self.db, a, "hours"), 1262.5)
        line = self.logs("exc3")[-1]
        self.assertEqual((line["section"], line["changes"]), ("Property", [{"field": "Hour Meter", "from": "1200", "to": "1262.5"}]))

    def test_a_vehicle_gets_an_odometer_log_row(self):
        lk = self.put_on("truck1")
        self.as_(CREW)
        r = self.client.post(f"/construction/fleet-links/{lk}/reading", json={"value": 48210, "date": "2026-12-03"})
        self.assertEqual(r.status_code, 200, r.text)
        rows = self.db.query(models.PropertyRecord).filter_by(property_id="truck1", collection="odometer").all()
        self.assertEqual([(x.payload["date"], x.payload["mileage"]) for x in rows], [("2026-12-03", 48210)])
        a = self.fresh(models.PropertyAsset, "truck1")
        self.assertEqual(maintenance_services.asset_reading(self.db, a, "odometer"), 48210)

    def test_the_narrow_mode_refuses_anything_else(self):
        a = self.fresh(models.PropertyAsset, "exc3")
        crew = {"email": CREW, "level": 1}
        bad = pa.Changes(properties=pa.RowOps(upsert=[{**a.payload, "id": "exc3", "hours": 1300, "serial": "X",
                                                       "_rev": a.updated_at}]))
        with self.assertRaises(pa.HTTPException):
            pa.post_job_meter(bad, self.db, crew, "exc3")
        other = pa.Changes(properties=pa.RowOps(upsert=[{"id": "austin", "name": "Greens Austin", "hours": 5}]))
        with self.assertRaises(pa.HTTPException):
            pa.post_job_meter(other, self.db, crew, "exc3")

    def test_off_the_job_takes_no_reading_and_outsiders_none(self):
        lk = self.put_on()
        self.assertEqual(self.client.post(f"/construction/equipment-links/{lk}/end").status_code, 200)
        self.as_(CREW)
        self.assertEqual(self.client.post(f"/construction/fleet-links/{lk}/reading", json={"value": 1300}).status_code, 409)


class Down(Base):
    def test_open_tickets_on_the_machine_show_beside_it(self):
        self.put_on()
        self.db.add(models.TaskTicket(id="t1", code="T-1", subject="Hydraulic leak", status="new",
                                      equipment_asset_id="exc3", property_asset_id="austin"))
        self.db.add(models.TaskTicket(id="t2", code="T-2", subject="Old", status="closed", equipment_asset_id="exc3"))
        self.db.commit()
        self.as_(CREW)
        f = self.client.get("/construction/projects/pa/equipment").json()["fleet"][0]
        self.assertEqual(f["openTickets"], 1)
