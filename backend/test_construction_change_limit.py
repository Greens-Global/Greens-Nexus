"""The change order limit (Neil, 12/29/2026, construction_change_limit.py).

Pins:
  * off until an administrator sets it; per company over the default; a
    company can have none of its own (0) or go back to the default;
  * over it, one with a client is not sent and one with a sub is not approved
    until somebody other than its writer is named - at the limit, under it and
    a credit go on as before;
  * who is offered includes the company's managers and a Super Administrator
    of another company, never the caller or someone who left;
  * Workflows reads a yes or no, before anything goes out, and never an amount.

Run: python -m pytest test_construction_change_limit.py -q -p no:cacheprovider
"""
import json
import os
import tempfile
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

import auth                      # noqa: E402
import cache                     # noqa: E402
import construction_change_limit as lim  # noqa: E402
import models                    # noqa: E402
from construction_jobs_testkit import A, ADMIN, B, CREW, MGR_A, MGR_A2, MGR_B, JobsBase, iso  # noqa: E402
from routers import esign        # noqa: E402

CM = models.ConstructionCommitment
URL = "/construction/change-order-limit"
WALLED = "admin.a@greensglobal.com"


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        self._p = [mock.patch.object(esign, "_storage_put", return_value=esign._StorageResult(True)),
                   mock.patch.object(esign, "_notify_party", return_value=None)]
        for p in self._p:
            p.start()
        self.db.query(CM).delete(synchronize_session=False)
        self.db.add(models.NexusEmployee(id="e-adm-a", first_name="Alex", last_name="Admin", work_email=WALLED, status="active",
                                         deleted_at="", company=A))
        self.db.add(models.NexusRole(email=WALLED, role="administrator", assigned_by="test"))
        # The Super Administrator works in the OTHER company.
        self.db.query(models.NexusEmployee).filter_by(work_email=ADMIN).update({"company": B})
        self.db.add(CM(id="cm-1", project_id="pa", number="SC-001", kind="subcontract", vendor_id="V-100", vendor_name="Acme Grading",
                       title="Grading", original_amount=40000.0, amount=40000.0, status="active", cost_code="", waivers=[],
                       created_at=iso(), modified_at=iso()))
        self.db.commit()
        cache.module_grants.invalidate()
        self.as_(MGR_A)

    def tearDown(self):
        for p in self._p:
            p.stop()
        super().tearDown()

    def limit(self, amount, company=""):
        self.as_(ADMIN)
        r = self.client.put(f"{URL}?company={company}", json={"amount": amount})
        self.assertEqual(r.status_code, 200, r.text)
        self.as_(MGR_A)
        return r.json()

    def co(self, amount, **kw):
        r = self.client.post("/construction/projects/pa/change-orders",
                             json={"title": "Rock excavation", "amount": amount, "reason": "unforeseen", **kw})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["id"]

    def act(self, cid, what):
        return self.client.post(f"/construction/change-orders/{cid}/{what}", json={})

    def changes(self):
        return self.client.get("/construction/projects/pa/changes").json()


class Settings(Base):
    def test_it_is_off_layers_by_company_and_is_an_administrators(self):
        self.as_(ADMIN)
        self.assertEqual(self.client.get(URL).json(), {"amount": 0.0, "company": "", "hasOverride": False})
        self.limit(25000)
        self.assertEqual((lim.limit_for(self.db, A), lim.limit_for(self.db, B)), (25000.0, 25000.0))
        self.db.expire_all()
        self.assertTrue(self.limit(5000, A)["hasOverride"])
        self.db.rollback()
        self.assertEqual((lim.limit_for(self.db, A), lim.limit_for(self.db, B)), (5000.0, 25000.0))
        self.limit(0, A)                                    # this company has none, whatever the default says
        self.db.rollback()
        self.assertEqual(lim.limit_for(self.db, A), 0.0)
        self.as_(ADMIN)
        back = self.client.put(f"{URL}?company={A}", json={"reset": True}).json()
        self.assertEqual((back["amount"], back["hasOverride"]), (25000.0, False))
        for bad in ('{"amount": -5}', '{"amount": 1e300}', '{"amount": Infinity}'):
            r = self.client.put(URL, content=bad, headers={"content-type": "application/json"})
            self.assertEqual(r.status_code, 422, bad)
        self.as_(MGR_A)
        self.assertEqual((self.client.get(URL).status_code, self.client.put(URL, json={"amount": 1}).status_code), (403, 403))

    def test_an_administrator_of_one_company_sets_that_one_only(self):
        self.as_(WALLED)
        self.assertEqual(self.client.put(f"{URL}?company={A}", json={"amount": 900}).status_code, 200)
        self.assertEqual(self.client.put(f"{URL}?company={B}", json={"amount": 900}).status_code, 403)
        self.assertEqual(self.client.put(URL, json={"amount": 900}).status_code, 403)


class Over(Base):
    def test_with_a_sub_it_waits_for_someone_else(self):
        self.limit(5000)
        at, credit = self.co(5000, commitment_id="cm-1"), self.co(-9000, commitment_id="cm-1")
        self.assertEqual((self.act(at, "approve").status_code, self.act(credit, "approve").status_code), (200, 200))
        big = self.co(5000.01, commitment_id="cm-1")
        rows = {c["id"]: c["overLimit"] for c in self.changes()["changeOrders"]}
        self.assertEqual((rows[big], rows[at], rows[credit]), (True, False, False))
        r = self.act(big, "approve")
        self.assertEqual(r.status_code, 422)
        self.assertIn("over the company's limit", r.json()["detail"])
        self.assertEqual(self.fresh(CM, "cm-1").amount, 36000.0)         # nothing was added
        self.assertEqual(self.client.patch(f"/construction/change-orders/{big}", json={"approver_email": ADMIN}).status_code, 200)
        self.assertEqual(self.act(big, "send").json()["status"], "awaiting_approval")
        self.as_(ADMIN)
        self.assertEqual(self.act(big, "approve").json()["status"], "approved")
        self.assertEqual(self.fresh(CM, "cm-1").amount, 41000.01)

    def test_its_writer_is_not_the_someone_else(self):
        self.limit(5000)
        big = self.co(8000, commitment_id="cm-1")
        self.as_(MGR_A2)
        job = self.db.get(models.ConstructionProject, "pa")
        job.manager_emails = [MGR_A, MGR_A2]
        self.db.commit()
        self.assertEqual(self.client.patch(f"/construction/change-orders/{big}", json={"approver_email": MGR_A}).status_code, 200)
        self.as_(MGR_A)
        r = self.act(big, "approve")
        self.assertEqual(r.status_code, 422)
        self.assertIn("other than its writer", r.json()["detail"])

    def test_with_the_client_it_is_not_sent_until_it_is_approved(self):
        self.limit(5000)
        signer = {"signer_name": "Dana Owens", "signer_email": "dana@example.com"}
        r = self.act(self.co(9000, **signer), "send")
        self.assertEqual(r.status_code, 422)
        self.assertEqual(self.db.query(models.HrSignRequest).count(), 0)
        self.assertEqual(self.act(self.co(4000, **signer), "send").json()["status"], "sent")
        ok = self.co(9000, approver_email=MGR_A2, **signer)
        self.assertEqual(self.act(ok, "send").json()["status"], "awaiting_approval")
        self.as_(MGR_A2)
        self.assertEqual(self.act(ok, "approve").json()["status"], "sent")

    def test_no_limit_changes_nothing(self):
        cid = self.co(900000, commitment_id="cm-1")
        self.assertEqual(self.act(cid, "approve").status_code, 200)
        self.assertEqual(self.changes()["limit"], 0)


class WhoIsOffered(Base):
    def test_the_companys_managers_and_a_super_administrator_never_me_or_a_leaver(self):
        got = {a["email"]: a["name"] for a in self.changes()["approvers"]}
        self.assertEqual(set(got), {MGR_A2, WALLED, ADMIN})
        self.assertEqual(got[WALLED], "Alex Admin")
        self.db.query(models.NexusEmployee).filter_by(work_email=MGR_A2).update({"status": "offboarded"})
        self.db.commit()
        self.assertNotIn(MGR_A2, {a["email"] for a in self.changes()["approvers"]})
        # Another company's manager is not offered, nor taken.
        self.assertNotIn(MGR_B, got)
        cid = self.co(100, commitment_id="cm-1")
        self.assertEqual(self.client.patch(f"/construction/change-orders/{cid}", json={"approver_email": MGR_B}).status_code, 422)

    def test_the_crew_sees_neither_the_limit_nor_the_list(self):
        self.limit(5000)
        self.as_(CREW)
        d = self.changes()
        self.assertEqual((d["limit"], d["approvers"], d["changeOrders"]), (0, [], []))


class InWorkflows(Base):
    def test_a_yes_or_no_before_anything_goes_out(self):
        self.limit(5000)
        self.db.query(models.WorkflowEvent).delete()
        self.db.commit()
        from routers import construction_handover as ch
        seen, real = [], ch._emit

        def spy(db, key, subject, user, **kw):
            seen.append((key, subject.wf_over_limit, subject.status))
            return real(db, key, subject, user, **kw)
        with mock.patch.object(ch, "_emit", side_effect=spy):
            for amount in (9000, 100):
                self.assertEqual(self.act(self.co(amount, commitment_id="cm-1", approver_email=MGR_A2), "send").status_code, 200)
        self.assertEqual(seen, [("change_order.approval_asked", True, "awaiting_approval"),
                                ("change_order.approval_asked", False, "awaiting_approval")])
        from workflows import catalog
        catalog.load_packs()
        fields = {f.key: f.type for f in catalog.ENTITIES["change_order"].fields}
        self.assertEqual(fields["over_limit"], "bool")
        self.assertFalse({"amount", "limit"} & set(fields))
        self.assertNotIn("9000", json.dumps([str(e.payload) for e in self.db.query(models.WorkflowEvent).all()]))

    def test_the_companys_own_limit_wins_there_too(self):
        self.limit(5000)
        self.limit(0, A)
        cid = self.co(9000, commitment_id="cm-1")
        self.assertFalse(self.db.get(models.ConstructionChangeOrder, cid).wf_over_limit)
        self.assertEqual(auth.tiers_by_email(self.db).get(ADMIN), "super")
