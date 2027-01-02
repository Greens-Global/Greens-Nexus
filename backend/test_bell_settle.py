"""
Stale notices (Neil, 12/10/2026, bell_settle.py / bell_reconcile.py): a notice
that asks someone to act is settled once the thing it asks about moved on -
whichever path moved it - and the half-hourly check settles what a bulk write
moved. Settled = actioned, off the bar, kept in the bell; never deleted.

Throwaway sqlite.  python -m unittest test_bell_settle -v
"""
import json
import os
import tempfile
import unittest
import uuid

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import atexit  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

import bell_reconcile  # noqa: E402
import bell_settle  # noqa: E402

N = models.NexusNotification
ANA, BO, HR = "ana@example.com", "bo@example.com", "hr@example.com"


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (N, models.HrSignRequest, models.HrSignParty, models.KbDocument, models.KbSignature,
                  models.HrLifeEvent, models.WorkflowApproval):
            self.db.query(m).delete()
        self.db.commit()

    def bell(self, to, title, ref, *, ntype="custom_alert", priority=1, by="", action=None):
        n = N(id=str(uuid.uuid4()), type=ntype, recipient=to, title=title, body="", ref_id=ref, item_name="",
              requested_by=by, action=json.dumps(action) if action else "", actioned=False, read_by="",
              company="", created_at="2026-12-10T10:00:00+00:00",
              priority=priority)
        self.db.add(n)
        self.db.commit()
        return n.id

    def is_open(self, nid):
        self.db.expire_all()
        n = self.db.get(N, nid)
        self.assertIsNotNone(n, "a settled notice is never deleted")
        return not n.actioned


class NexusSignTests(Base):
    def _envelope(self):
        req = models.HrSignRequest(id=str(uuid.uuid4()), title="Offer", status="pending")
        a = models.HrSignParty(id=str(uuid.uuid4()), request_id=req.id, email=ANA, status="notified")
        b = models.HrSignParty(id=str(uuid.uuid4()), request_id=req.id, email=BO, status="waiting")
        self.db.add_all([req, a, b])
        self.db.commit()
        return req, a, b

    def test_a_signer_who_signed_owes_nothing_more(self):
        req, a, _b = self._envelope()
        na = self.bell(ANA, "Signature Required: Offer", req.id)
        nb = self.bell(BO, "Signature Required: Offer", req.id)
        a.status = "signed"
        self.db.commit()
        self.assertFalse(self.is_open(na))
        self.assertTrue(self.is_open(nb))
        self.assertEqual(self.db.get(N, na).priority, 0)      # off the bar

    def test_voided_declined_expired_completed_settle_everyone(self):
        for end in ("voided", "declined", "expired", "completed"):
            with self.subTest(end=end):
                req, _a, _b = self._envelope()
                na = self.bell(ANA, "Signature Required: Offer", req.id)
                nb = self.bell(BO, "Signature Required: Offer", req.id)
                news = self.bell(HR, "Signature Declined: Offer", req.id, priority=0)
                req.status = end
                self.db.commit()
                self.assertFalse(self.is_open(na))
                self.assertFalse(self.is_open(nb))
                self.assertTrue(self.is_open(news))           # only the asks to sign

    def test_check_settles_a_bulk_void_and_leaves_a_live_envelope(self):
        req, _a, _b = self._envelope()
        live, _a2, _b2 = self._envelope()
        dead = self.bell(ANA, "Signature Required: Offer", req.id)
        keep = self.bell(ANA, "Signature Required: Offer", live.id)
        self.db.query(models.HrSignRequest).filter_by(id=req.id).update({"status": "voided"})
        self.db.commit()
        self.assertTrue(self.is_open(dead))                   # no hook saw the bulk write
        self.assertEqual(bell_reconcile.reconcile(self.db).get("esign"), 1)
        self.assertFalse(self.is_open(dead))
        self.assertTrue(self.is_open(keep))


class PolicyTests(Base):
    def test_signing_a_policy_settles_its_ask(self):
        d = models.KbDocument(id="doc-1", title="Code of Conduct", status="approved", version="1.0", major=1, require_ack=True)
        self.db.add(d)
        for e in (ANA, BO):   # both still work here, so both are asked
            self.db.add(models.NexusEmployee(id=str(uuid.uuid4()), first_name=e.split("@")[0].title(), last_name="Test", work_email=e, status="active", deleted_at=""))
        self.db.commit()
        na = self.bell(ANA, "Please Sign a Policy", d.id, ntype="kb_sign_required")
        nb = self.bell(BO, "Please Sign a Policy", d.id, ntype="kb_sign_required")
        self.db.add(models.KbSignature(id="sig-1", doc_id=d.id, version="1.0", major=1, user_email=ANA))
        self.db.commit()
        self.assertFalse(self.is_open(na))
        self.assertTrue(self.is_open(nb))
        bell_reconcile.reconcile(self.db)                     # Bo still has not signed
        self.assertTrue(self.is_open(nb))
        d.status = "archived"
        self.db.commit()
        bell_reconcile.reconcile(self.db)                     # nothing left to sign
        self.assertFalse(self.is_open(nb))


class PacketTests(Base):
    def _ev(self):
        ev = models.HrLifeEvent(id=str(uuid.uuid4()), kind="hire", status="sent", subject_name="Ana")
        self.db.add(ev)
        self.db.commit()
        return ev

    def test_voided_or_expired_settles_every_ask(self):
        for end in ("voided", "expired"):
            with self.subTest(end=end):
                ev = self._ev()
                n = self.bell(HR, "Ready to Verify - Hiring Packet for Ana", ev.id, by="nexus-sign")
                ev.status = end
                self.db.commit()
                self.assertFalse(self.is_open(n))

    def test_completed_settles_the_signing_asks_only(self):
        ev = self._ev()
        verify = self.bell(HR, "Ready to Verify - Hiring Packet for Ana", ev.id, by="nexus-sign")
        pay = self.bell(HR, "Enter Pay for Ana", ev.id, by="nexus-sign")
        ev.status = "completed"
        self.db.commit()
        self.assertFalse(self.is_open(verify))
        self.assertTrue(self.is_open(pay))                    # completion's own next step
        bell_reconcile.reconcile(self.db)
        self.assertTrue(self.is_open(pay))


class WorkflowApprovalTests(Base):
    def test_check_settles_a_decided_or_answered_ask(self):
        ap = models.WorkflowApproval(id="ap-1", run_id="r", workflow_id="w", step_id="s", workflow_name="Spend",
                                     approvers=[ANA, BO], mode="all", question="OK?", options=["Approve", "Decline"],
                                     responses=[{"email": ANA, "option": "Approve"}], outcome="")
        self.db.add(ap)
        self.db.commit()
        na = self.bell(ANA, "Approval Needed: Spend", "wf-approval:ap-1")
        nb = self.bell(BO, "Approval Needed: Spend", "wf-approval:ap-1")
        bell_reconcile.reconcile(self.db)
        self.assertFalse(self.is_open(na))                    # Ana answered
        self.assertTrue(self.is_open(nb))                     # Bo still owes it
        ap.outcome = "Approve"
        self.db.commit()
        bell_reconcile.reconcile(self.db)
        self.assertFalse(self.is_open(nb))

    def test_settle_helper_scopes(self):
        a = self.bell(ANA, "Approval Needed: Spend", "wf-approval:x")
        b = self.bell(BO, "Approval Needed: Spend", "wf-approval:x")
        self.assertEqual(bell_settle.settle(self.db, ref_id="wf-approval:x", recipients=[ANA.upper()]), 1)
        self.db.commit()
        self.assertFalse(self.is_open(a))
        self.assertTrue(self.is_open(b))
        self.assertEqual(bell_settle.settle(self.db, ref_id=""), 0)


class ClosedListTests(Base):
    """Neil, 12/11/2026: a settled notice moves to the bell's Closed list."""
    def test_settled_goes_to_the_recipients_closed_list_and_restore_brings_it_back(self):
        from routers import notifications
        nid = self.bell(ANA, "Approval Needed: Spend", "wf-approval:y")
        bell_settle.settle(self.db, ref_id="wf-approval:y")
        self.db.commit()
        n = self.db.get(N, nid)
        self.assertEqual(n.closed_by, ANA)
        bell_settle.close(n)                                   # twice is once
        self.assertEqual(n.closed_by, ANA)
        notifications._set_closed(n, ANA, False)               # Restore
        self.assertEqual(n.closed_by, "")

    def test_the_check_closes_too_and_a_broadcast_is_only_actioned(self):
        req = models.HrSignRequest(id=str(uuid.uuid4()), title="Offer", status="voided")
        self.db.add(req)
        self.db.commit()
        mine = self.bell(ANA, "Signature Required: Offer", req.id)
        everyone = self.bell("", "Approval Needed: Spend", "wf-approval:z")
        bell_reconcile.reconcile(self.db)
        bell_settle.settle(self.db, ref_id="wf-approval:z")
        self.db.commit()
        self.assertEqual(self.db.get(N, mine).closed_by, ANA)
        self.assertFalse(self.is_open(everyone))
        self.assertEqual(self.db.get(N, everyone).closed_by or "", "")

    def test_a_rollup_resolved_goes_to_closed(self):
        import notify_rollup
        nid = self.bell(BO, "Late Punch", "rollup-key", priority=1)
        self.assertTrue(notify_rollup.resolve_rollup(self.db, recipient=BO, key="rollup-key",
                                                     title="Late Punch - Settled", line="All in"))
        self.db.commit()
        n = self.db.get(N, nid)
        self.assertEqual((n.actioned, n.priority, n.closed_by), (True, 0, BO))


class UnknownIsLeftAlone(Base):
    def test_a_check_that_cannot_tell_leaves_the_notice(self):
        # A life-event-style notice whose packet is not found: None, never settled.
        n = self.bell(HR, "Ready to Verify - Hiring Packet for Ana", "no-such-event", by="nexus-sign")
        bell_reconcile.reconcile(self.db)
        self.assertTrue(self.is_open(n))


if __name__ == "__main__":
    unittest.main()
