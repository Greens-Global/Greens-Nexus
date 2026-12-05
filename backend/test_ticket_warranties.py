"""Live warranties on a ticket and the warranty-work mark (Neil, 12/04/2026,
construction plan Round Two - Tickets; ticket_warranties.py).

Pins:
  * a ticket on a property (or a machine) lists the warranties in force there
    today - Asset Management's Warranties rows (ISO or US dates) and a job's
    warranties not yet handed over - never an expired or not-yet-started one,
    never a job warranty twice once it is handed over;
  * whoever may open the ticket reads them; a private property's are kept
    from someone who may not see it;
  * only the desk marks warranty work, only under a warranty in force there;
    clearing it works; each leaves one ticket activity row.

Run: python -m pytest test_ticket_warranties.py -q
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)

import models  # noqa: E402
from construction_jobs_testkit import A, ADMIN, CREW, JobsBase, iso  # noqa: E402


class Warranties(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        add = self.db.add
        add(models.PropertyAsset(id="prop-1", payload={"name": "Escondido Yard", "asset_kind": "property"}))
        add(models.PropertyAsset(id="prop-hidden", payload={"name": "Owner House", "private": True, "asset_kind": "property"}))
        add(models.PropertyRecord(id="w-roof", property_id="prop-1", collection="warranties",
                                  payload={"scope": "Roof", "party": "Acme Roofing", "expiration": "2099-01-31"}))
        add(models.PropertyRecord(id="w-us", property_id="prop-1", collection="warranties",
                                  payload={"scope": "Gate operator", "party": "LiftMaster", "expiration": "12/31/2098"}))
        add(models.PropertyRecord(id="w-old", property_id="prop-1", collection="warranties",
                                  payload={"scope": "Old paint", "expiration": "2020-01-01"}))
        add(models.PropertyRecord(id="w-later", property_id="prop-1", collection="warranties",
                                  payload={"scope": "Not yet", "startDate": "2098-01-01", "expiration": "2099-01-01"}))
        add(models.PropertyRecord(id="w-hidden", property_id="prop-hidden", collection="warranties",
                                  payload={"scope": "Hidden HVAC", "expiration": "2099-01-01"}))
        job = self.fresh(models.ConstructionProject, "pa")
        job.property_id = "prop-1"
        add(models.ConstructionCloseoutRecord(id="cr-motor", project_id="pa", kind="warranty", title="Gate motor",
                                              vendor="Builder Co", start_on="2026-01-01", end_on="2099-06-30",
                                              written={}, deleted_at="", created_at=iso(), modified_at=iso()))
        add(models.ConstructionCloseoutRecord(id="cr-done", project_id="pa", kind="warranty", title="Paving",
                                              vendor="Builder Co", end_on="2099-06-30", written={"asset": {"id": "x"}},
                                              deleted_at="", created_at=iso(), modified_at=iso()))
        for tid, prop, req in (("t1", "prop-1", CREW), ("t-hidden", "prop-hidden", CREW), ("t-none", "", CREW)):
            add(models.TaskTicket(id=tid, code=tid.upper(), subject="Gate", status="open", requester_email=req,
                                  company_id=A, property_asset_id=prop, created_at=iso(), modified_at=iso(), deleted_at=""))
        self.db.commit()

    def test_the_warranties_in_force_on_the_ticket_property(self):
        self.as_(CREW)    # the requester, off the desk
        r = self.client.get("/task-tickets/t1/warranties")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        # Soonest to end first; the expired, the not-yet-started and the job
        # warranty already handed over are left out.
        self.assertEqual([(w["source"], w["scope"], w["expiration"]) for w in body["warranties"]],
                         [("asset", "Gate operator", "2098-12-31"), ("asset", "Roof", "2099-01-31"),
                          ("job", "Gate motor", "2099-06-30")])
        motor = next(w for w in body["warranties"] if w["source"] == "job")
        self.assertEqual((motor["jobId"], motor["party"]), ("pa", "Builder Co"))
        self.assertFalse(body["canMark"])
        self.assertEqual(self.client.get("/task-tickets/t-none/warranties").json()["warranties"], [])
        # A private property's warranties stay with those who may see it.
        self.assertEqual(self.client.get("/task-tickets/t-hidden/warranties").json()["warranties"], [])

    def test_only_the_desk_marks_warranty_work_under_one_in_force(self):
        self.as_(CREW)
        self.assertEqual(self.client.put("/task-tickets/t1/warranty-work", json={"source": "asset", "id": "w-roof"}).status_code, 403)
        self.as_(ADMIN)
        self.assertEqual(self.client.put("/task-tickets/t1/warranty-work", json={"source": "asset", "id": "w-old"}).status_code, 422)
        self.assertEqual(self.client.put("/task-tickets/t1/warranty-work", json={"source": "asset", "id": "w-hidden"}).status_code, 422)
        r = self.client.put("/task-tickets/t1/warranty-work", json={"source": "job", "id": "cr-motor"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["warrantyWork"]["scope"], "Gate motor")
        self.assertEqual(self.client.get("/task-tickets/t1/warranties").json()["warrantyWork"]["id"], "cr-motor")
        self.assertEqual(self.client.put("/task-tickets/t1/warranty-work", json={"id": ""}).json()["warrantyWork"], {})
        types = [a.type for a in self.db.query(models.TaskActivity).filter_by(entity_kind="ticket", entity_id="t1")]
        self.assertEqual(types.count("warranty_work"), 1)
        self.assertEqual(types.count("warranty_work_cleared"), 1)
