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
    US dates) and when it is closed out - never the property row itself.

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

import construction_property as cp    # noqa: E402
import models                          # noqa: E402
from construction_jobs_testkit import ADMIN, CREW, MGR_A, JobsBase  # noqa: E402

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
