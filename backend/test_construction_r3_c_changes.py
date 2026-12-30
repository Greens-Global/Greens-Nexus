"""Construction change orders, the 12/29/2026 build.

Pins:
  * a change order WITH A SUB (Neil, 12/29/2026): made against one of the
    job's commitments, it needs no signer and no Nexus Sign; approved by the
    named approver - or, with nobody named, by a job manager who may see its
    cost - it raises that commitment once, with a row on the commitment's
    history naming it, and counts as an approved change in the budget on the
    commitment's line; Void takes the amount back;
  * Changes and Money read ONE sum: a draft is not pending, and the contract
    is the same figure on both;
  * a change order's Nexus Sign envelope opens for the job's cost viewers,
    its sender and its signer only, is off the general list, and its message
    carries no amount;
  * an owner's signature on an envelope whose change order was left
    "sending" is kept, not ignored.

Run: python -m pytest test_construction_r3_c_changes.py -q -p no:cacheprovider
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

import cache                 # noqa: E402
import construction_changes  # noqa: E402
import models                # noqa: E402
from construction_jobs_testkit import CREW, MGR_A, MGR_A2, OUTSIDER, JobsBase, iso  # noqa: E402
from routers import esign    # noqa: E402

CO, CM = models.ConstructionChangeOrder, models.ConstructionCommitment


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        self._p = [mock.patch.object(esign, "_storage_put", return_value=esign._StorageResult(True)),
                   mock.patch.object(esign, "_notify_party", return_value=None)]
        for p in self._p:
            p.start()
        for m in (models.NexusGroup, models.NexusGroupMember, CM, models.ConstructionBudgetLine, models.ConstructionDraw):
            self.db.query(m).delete(synchronize_session=False)
        job = self.db.get(models.ConstructionProject, "pa")
        job.manager_emails = [MGR_A, MGR_A2]
        job.contract_value = 100000.0
        self.db.add(CM(id="cm-1", project_id="pa", number="SC-001", kind="subcontract", vendor_id="V-100", vendor_name="Acme Grading",
                       title="Grading", original_amount=40000.0, amount=40000.0, status="active", cost_code="02-100", waivers=[],
                       created_at=iso(), modified_at=iso()))
        self.db.add(models.ConstructionBudgetLine(id="bl-1", project_id="pa", cost_code="02-100", label="Sitework",
                                                  original_amount=50000.0, amount=50000.0, sort=1, status="active",
                                                  created_at=iso(), modified_at=iso()))
        self.db.commit()
        cache.module_grants.invalidate()
        self.as_(MGR_A)

    def tearDown(self):
        for p in self._p:
            p.stop()
        super().tearDown()

    def co(self, **kw):
        body = {"title": "Rock excavation", "amount": 4200, "reason": "unforeseen", **kw}
        r = self.client.post("/construction/projects/pa/change-orders", json=body)
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()

    def act(self, cid, what, body=None):
        return self.client.post(f"/construction/change-orders/{cid}/{what}", json=body or {})

    def changes(self):
        return self.client.get("/construction/projects/pa/changes").json()


class WithASub(Base):
    def test_approved_inside_it_raises_the_commitment_once(self):
        c = self.co(commitment_id="cm-1", signer_name="Nobody", signer_email="n@x.com")
        self.assertEqual((c["kind"], c["commitmentId"], c["vendorName"], c["costCode"], c["signerName"], c["signerEmail"], c["status"]),
                         ("sub", "cm-1", "Acme Grading", "02-100", "", "", "draft"))
        # Nobody outside signs it: it is not sent anywhere.
        r = self.act(c["id"], "send")
        self.assertEqual((r.status_code, self.db.query(models.HrSignRequest).count()), (422, 0))
        self.as_(CREW)
        self.assertEqual(self.act(c["id"], "approve").status_code, 403)
        self.as_(MGR_A)
        r = self.act(c["id"], "approve")
        self.assertEqual((r.status_code, r.json()["status"], r.json()["approvedBy"]), (200, "approved", MGR_A))
        self.assertEqual(self.fresh(CM, "cm-1").amount, 44200.0)
        self.assertEqual(self.act(c["id"], "approve").status_code, 409)                 # once
        self.assertEqual(self.fresh(CM, "cm-1").amount, 44200.0)
        row = (self.db.query(models.ConstructionActivity)
               .filter_by(entity_kind="commitment", entity_id="cm-1", type="commitment_changed").one())
        self.assertEqual((row.before, row.after["amount"], row.after["changeOrderId"]), ({"amount": 40000.0}, 44200.0, c["id"]))
        self.assertIn(f"Change order {c['number']}", row.detail)
        self.assertEqual(self.db.query(models.HrSignRequest).count(), 0)                # never an envelope
        # An approved change in the budget, on the commitment's line; the client's contract does not move.
        self.db.add(models.NexusGroup(id="g", name="Acct", allowed_modules="accounting:viewer"))
        self.db.add(models.NexusGroupMember(group_id="g", email=MGR_A))
        self.db.commit()
        cache.module_grants.invalidate()
        m = self.client.get("/construction/projects/pa/money").json()
        line = m["budgetLines"]["rows"][0]
        self.assertEqual((m["changes"]["approved"], m["budget"]["amount"], line["changes"], line["budget"], m["contract"]),
                         (4200.0, 54200.0, 4200.0, 54200.0, 100000.0))
        self.assertEqual(self.fresh(models.ConstructionProject, "pa").contract_value, 100000.0)
        t = self.changes()["totals"]
        self.assertEqual((t["signed"], t["subApproved"], t["clientSigned"]), (4200.0, 4200.0, 0.0))
        # Void takes it back off the commitment, with its own row.
        r = self.act(c["id"], "void", {"note": "Priced twice"})
        self.assertEqual((r.status_code, r.json()["status"], self.fresh(CM, "cm-1").amount), (200, "void", 40000.0))
        self.assertEqual(self.db.query(models.ConstructionActivity).filter_by(entity_id="cm-1", type="commitment_changed").count(), 2)
        self.assertEqual(self.changes()["totals"]["signed"], 0.0)

    def test_a_named_approver_is_asked_first(self):
        c = self.co(commitment_id="cm-1", approver_email=MGR_A2)
        self.assertEqual(self.act(c["id"], "approve").status_code, 403)                 # waiting on someone else
        r = self.act(c["id"], "send")
        self.assertEqual((r.status_code, r.json()["status"]), (200, "awaiting_approval"))
        bell = self.db.query(models.NexusNotification).filter_by(recipient=MGR_A2, ref_id=f"co:{c['id']}").one()
        self.assertIn("raise Acme Grading's commitment", bell.body)
        self.assertEqual(self.changes()["totals"]["pending"], 4200.0)
        self.as_(MGR_A2)
        r = self.act(c["id"], "approve")
        self.assertEqual((r.status_code, r.json()["status"], self.fresh(CM, "cm-1").amount), (200, "approved", 44200.0))
        # The named approver may approve one still in Draft, too (nobody pressed Send).
        self.as_(MGR_A)
        d = self.co(commitment_id="cm-1", approver_email=MGR_A2, amount=100)
        self.as_(MGR_A2)
        self.assertEqual((self.act(d["id"], "approve").json()["status"], self.fresh(CM, "cm-1").amount), ("approved", 44300.0))

    def test_what_it_may_be_made_against(self):
        r = self.client.post("/construction/projects/pa/change-orders", json={"title": "x", "amount": 1, "commitment_id": "nope"})
        self.assertEqual(r.status_code, 422)
        cm = self.fresh(CM, "cm-1")
        cm.status = "void"
        self.db.commit()
        r = self.client.post("/construction/projects/pa/change-orders", json={"title": "x", "amount": 1, "commitment_id": "cm-1"})
        self.assertEqual(r.status_code, 409)
        cm = self.fresh(CM, "cm-1")
        cm.status = "active"
        self.db.commit()
        # A credit never takes a commitment below zero; a closed one is reopened first.
        c = self.co(commitment_id="cm-1", amount=-50000)
        self.assertEqual((self.act(c["id"], "approve").status_code, self.fresh(CM, "cm-1").amount, self.fresh(CO, c["id"]).status),
                         (422, 40000.0, "draft"))
        # The Changes tab offers the job's commitments to cost viewers only.
        self.assertEqual([(x["id"], x["number"], x["vendorName"]) for x in self.changes()["commitments"]], [("cm-1", "SC-001", "Acme Grading")])
        self.as_(CREW)
        got = self.changes()
        self.assertEqual((got["commitments"], got["changeOrders"], got["totals"], got["contractValue"]), ([], [], None, None))


class OneSum(Base):
    def test_changes_and_money_say_the_same(self):
        self.db.add(models.NexusGroup(id="g", name="Acct", allowed_modules="accounting:viewer"))
        self.db.add(models.NexusGroupMember(group_id="g", email=MGR_A))
        self.db.commit()
        cache.module_grants.invalidate()
        self.co(amount=5000)                                                # a draft
        sent = self.co(amount=7000, title="Second", signer_name="Dana Owens", signer_email="dana@owner.com")
        self.assertEqual(self.act(sent["id"], "send").json()["status"], "sent")
        # Signed while the job had no contract value: on top of one typed later, on both tabs.
        self.db.add(CO(id="co-old", project_id="pa", number="CO-900", title="Old", amount=4200, status="signed", deleted_at="", applied_at=""))
        self.db.commit()
        ch, m = self.changes(), self.client.get("/construction/projects/pa/money").json()
        self.assertEqual((ch["totals"]["pending"], ch["totals"]["draft"], ch["totals"]["signed"]), (7000.0, 5000.0, 4200.0))
        self.assertEqual((m["changes"]["pending"], m["changes"]["draft"], m["changes"]["approved"]), (7000.0, 5000.0, 4200.0))
        self.assertEqual((ch["contractValue"], m["contract"]), (104200.0, 104200.0))
        self.assertEqual(ch["totals"]["count"], 3)


class NexusSign(Base):
    def test_the_envelope_is_the_cost_viewers_only(self):
        for em in (OUTSIDER, MGR_A2, CREW):                                  # all three read Nexus Sign as HR
            self.db.add(models.NexusGroupMember(group_id="g-hr", email=em))
        self.db.add(models.NexusGroup(id="g-hr", name="HR Readers", allowed_modules="hr:viewer"))
        self.db.commit()
        cache.module_grants.invalidate()
        c = self.co(signer_name="Dana Owens", signer_email="dana@owner.com")
        self.assertEqual(self.act(c["id"], "send").json()["status"], "sent")
        req = self.db.query(models.HrSignRequest).one()
        self.assertNotIn("$", req.message)                                   # the amount is on the paper only
        self.assertIn(c["number"], req.message)
        for em in (OUTSIDER, CREW):                                          # HR readers who may not see the job's cost
            self.as_(em)
            self.assertEqual(self.client.get("/esign/requests").json(), [])
            self.assertEqual(self.client.get(f"/esign/requests/{req.id}").status_code, 404)
            self.assertEqual(self.client.get(f"/esign/requests/{req.id}/document").status_code, 404)
        self.as_(MGR_A2)                                                     # a manager of the job: its cost viewer
        self.assertEqual(self.client.get(f"/esign/requests/{req.id}").status_code, 200)
        self.assertEqual(self.client.get("/esign/requests").json(), [])     # still off the general list
        user = {"email": "dana@owner.com", "level": 1}
        self.assertTrue(construction_changes.can_view_envelope(self.db, req, user))            # its signer
        self.assertTrue(construction_changes.can_view_envelope(self.db, req, {"email": MGR_A, "level": 3}))   # its sender
        self.assertFalse(construction_changes.can_view_envelope(self.db, req, {"email": OUTSIDER, "level": 1}))

    def test_a_signature_on_a_send_that_never_finished_is_kept(self):
        c = self.co(signer_name="Dana Owens", signer_email="dana@owner.com")
        self.act(c["id"], "send")
        req = self.db.query(models.HrSignRequest).one()
        row = self.fresh(CO, c["id"])
        row.status, row.esign_request_id, row.modified_at = "sending", "", iso()      # as a server that died mid-send leaves it
        self.db.commit()
        req.status = "completed"
        esign._link_hook("completed", self.db, req)
        self.db.commit()
        row = self.fresh(CO, c["id"])
        self.assertEqual((row.status, row.esign_request_id, self.fresh(models.ConstructionProject, "pa").contract_value),
                         ("signed", req.id, 104200.0))

    def test_one_left_sending_whose_envelope_was_signed_reads_signed(self):
        c = self.co(signer_name="Dana Owens", signer_email="dana@owner.com")
        self.act(c["id"], "send")
        row = self.fresh(CO, c["id"])
        row.status, row.modified_at = "sending", "2026-01-01T00:00:00+00:00"
        req = self.db.query(models.HrSignRequest).one()
        req.status = "completed"                                             # signed, and the hook never ran (the server was down)
        self.db.commit()
        r = self.client.patch(f"/construction/change-orders/{c['id']}", json={"title": "x"})
        self.assertEqual(r.status_code, 409)                                 # not a draft to be changed and sent twice
        self.assertEqual((self.fresh(CO, c["id"]).status, self.fresh(models.ConstructionProject, "pa").contract_value), ("signed", 104200.0))


class ReportsOnly(Base):
    def test_an_outside_guest_executive_reads_none_of_it(self):
        guest = "ivy@investor.com"
        self.db.add(models.NexusEmployee(id="e-guest", first_name="Ivy", last_name="Investor", work_email=guest,
                                         status="active", deleted_at="", company="", identity_type="guest"))
        self.db.add(models.NexusGroup(id="grp-guest-ops", name="Investors", allowed_modules="ops:viewer"))
        self.db.add(models.NexusGroupMember(group_id="grp-guest-ops", email=guest))
        job = self.db.get(models.ConstructionProject, "pa")
        job.executive_emails = [guest]
        self.db.commit()
        cache.module_grants.invalidate()
        self.as_(guest)
        words = "You receive this job's published weekly reports."
        for path in ("/construction/projects/pa/changes", "/construction/projects/pa/closeout"):
            r = self.client.get(path)
            self.assertEqual((r.status_code, r.json()["detail"]), (403, words), path)
        self.assertEqual(self.client.get("/construction/projects/pa/money").json(), {"allowed": False, "reason": words})
        self.assertEqual(self.client.get("/construction/projects/pa/draws").json(), {"allowed": False, "reason": words})


class FieldTickets(Base):
    def test_an_unsigned_ticket_is_corrected_in_place(self):
        self.as_(CREW)
        t = self.client.post("/construction/projects/pa/field-tickets", json={"description": "Moved the gas lien"}).json()
        r = self.client.patch(f"/construction/field-tickets/{t['id']}", json={"description": "Moved the gas line 6 ft north"})
        self.assertEqual((r.status_code, r.json()["description"], r.json()["number"]), (200, "Moved the gas line 6 ft north", t["number"]))


if __name__ == "__main__":
    import unittest
    unittest.main()
