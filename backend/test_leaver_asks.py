"""
A leaver's open asks go to their backup (Neil, 12/11/2026: "Re sent to their
backup"; leaver_asks.py): where a module stores who may act, the record moves
with the notice; a signature is never moved, its sender picks a new signer;
the leaver's own notices go to their Closed list.

Throwaway sqlite.  python -m unittest test_leaver_asks -v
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
import leaver_asks  # noqa: E402

N = models.NexusNotification
LEO, BACK, EMP, NEWMGR, SENDER = ("leo@example.com", "back@example.com", "emp@example.com",
                                  "newmgr@example.com", "sender@example.com")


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
        for m in (N, models.NexusEmployee, models.ExpenseReimbursement, models.WorkflowApproval,
                  models.TimesheetReview, models.HrSignRequest, models.HrSignParty):
            self.db.query(m).delete()
        self.db.commit()
        self.leo = self.person(LEO, "Leo", "Park", status="offboarded")
        self.person(BACK, "Bea", "Back")
        self.person(EMP, "Em", "Ploy", manager=NEWMGR)
        self.person(NEWMGR, "Nia", "New")
        self.db.commit()

    def person(self, email, first, last, status="active", manager=""):
        p = models.NexusEmployee(id=str(uuid.uuid4()), work_email=email, first_name=first, last_name=last,
                                 display_name=f"{first} {last}", status=status, manager_email=manager)
        self.db.add(p)
        return p

    def bell(self, to, title, ref, *, ntype="custom_alert", action=None, by=""):
        n = N(id=str(uuid.uuid4()), type=ntype, recipient=to, title=title, body="Line one", ref_id=ref,
              item_name="", requested_by=by, action=json.dumps(action) if action else "", actioned=False,
              read_by="", company="", created_at="2026-12-10T10:00:00+00:00", priority=1)
        self.db.add(n)
        self.db.commit()
        return n.id

    def hand_on(self):
        out = leaver_asks.hand_on(self.db, self.leo, BACK, "hr@example.com")
        self.db.commit()
        self.db.expire_all()
        return out

    def open_for(self, who):
        return (self.db.query(N).filter(N.recipient == who, N.actioned == False).all())   # noqa: E712


class ReimbursementTests(Base):
    def test_the_backup_approves_it_now_and_hears_whose_it_was(self):
        r = models.ExpenseReimbursement(id=str(uuid.uuid4()), employee_email=EMP, employee_name="Em Ploy",
                                        status="submitted", approver_email=LEO, item="Gas", amount=10,
                                        currency="USD", history=[], receipts=[])
        self.db.add(r)
        self.db.commit()
        old = self.bell(LEO, "Reimbursement to Approve", r.id, ntype="reimbursement")
        out = self.hand_on()
        self.assertEqual(out["reimbursements"], 1)
        self.assertEqual(self.db.get(models.ExpenseReimbursement, r.id).approver_email, BACK)
        self.assertEqual(self.db.get(models.ExpenseReimbursement, r.id).history[-1]["action"], "approver_changed")
        mine = self.db.get(N, old)
        self.assertEqual((mine.actioned, mine.closed_by), (True, LEO))      # settled, into Closed, kept
        [new] = self.open_for(BACK)
        self.assertEqual((new.title, new.ref_id, new.priority), ("Reimbursement to Approve", r.id, 1))
        self.assertIn("Was waiting on Leo Park, who left on", new.body)
        # and the half-hourly check agrees the backup owes it
        bell_reconcile.reconcile(self.db)
        self.assertEqual(len(self.open_for(BACK)), 1)


class WorkflowApprovalTests(Base):
    def test_the_backup_takes_their_place_in_the_list(self):
        ap = models.WorkflowApproval(id=str(uuid.uuid4()), run_id="r", workflow_id="w", step_id="s",
                                     workflow_name="Spend", approvers=[LEO, "x@example.com"], mode="sequence",
                                     question="Approve?", options=["Approve", "Decline"], responses=[],
                                     outcome="", asked_at="2026-12-10T10:00:00+00:00", decided_at="")
        self.db.add(ap)
        self.db.commit()
        self.bell(LEO, "Approval Needed: Spend", f"wf-approval:{ap.id}", action={"view": "approvals"})
        self.hand_on()
        self.assertEqual(self.db.get(models.WorkflowApproval, ap.id).approvers, [BACK, "x@example.com"])
        [new] = self.open_for(BACK)
        self.assertEqual(new.ref_id, f"wf-approval:{ap.id}")
        bell_reconcile.reconcile(self.db)
        self.assertEqual(len(self.open_for(BACK)), 1)

    def test_an_answer_they_gave_stays_theirs(self):
        ap = models.WorkflowApproval(id=str(uuid.uuid4()), run_id="r", workflow_id="w", step_id="s",
                                     workflow_name="Spend", approvers=[LEO, "x@example.com"], mode="all",
                                     question="Approve?", options=["Approve"], outcome="",
                                     responses=[{"email": LEO, "answer": "Approve"}],
                                     asked_at="2026-12-10T10:00:00+00:00", decided_at="")
        self.db.add(ap)
        self.db.commit()
        self.hand_on()
        self.assertEqual(self.db.get(models.WorkflowApproval, ap.id).approvers, [LEO, "x@example.com"])


class TimeSheetTests(Base):
    def test_the_review_waits_on_the_employees_reviewer_now(self):
        r = models.TimesheetReview(id=str(uuid.uuid4()), employee_email=EMP, period_start="2026-11-30",
                                   period_end="2026-12-06", pay_type="hourly", status="with_manager",
                                   manager_email=LEO)
        self.db.add(r)
        self.db.commit()
        self.bell(LEO, "Time Sheet to Review", "", action={"view": "hr", "sub": "hr-time", "timecard": EMP,
                                                           "start": "2026-11-30", "payType": "hourly"})
        out = self.hand_on()
        self.assertEqual(out["timesheets"], 1)
        self.assertEqual(self.db.get(models.TimesheetReview, r.id).manager_email, NEWMGR)
        [new] = self.open_for(NEWMGR)
        self.assertEqual(new.title, "Time Sheet to Review")
        self.assertEqual(self.open_for(BACK), [])


class SignatureTests(Base):
    def test_a_signature_is_never_moved_its_sender_picks_a_new_signer(self):
        req = models.HrSignRequest(id=str(uuid.uuid4()), title="Lease", status="pending", created_by=SENDER)
        party = models.HrSignParty(id=str(uuid.uuid4()), request_id=req.id, email=LEO, status="notified")
        self.db.add_all([req, party])
        self.db.commit()
        self.bell(LEO, "Signature Required: Lease", req.id)
        out = self.hand_on()
        self.assertEqual(out["signers"], 1)
        self.assertEqual(self.db.get(models.HrSignParty, party.id).email, LEO)     # untouched
        self.assertEqual(self.open_for(BACK), [])
        [ask] = self.open_for(SENDER)
        self.assertEqual((ask.title, ask.ref_id), ("Pick a New Signer - Lease", bell_settle.NEW_SIGNER + req.id))
        # still owed while the leaver is the signer ...
        bell_reconcile.reconcile(self.db)
        self.assertEqual(len(self.open_for(SENDER)), 1)
        # ... and Change Signer settles it
        p = self.db.get(models.HrSignParty, party.id)
        p.email = "new@example.com"
        self.db.commit()
        self.assertEqual(self.open_for(SENDER), [])

    def test_their_own_paper_is_left_to_the_exit(self):
        req = models.HrSignRequest(id=str(uuid.uuid4()), title="Separation", status="pending",
                                   created_by=SENDER, employee_id=self.leo.id)
        self.db.add_all([req, models.HrSignParty(id=str(uuid.uuid4()), request_id=req.id, email=LEO,
                                                 status="notified")])
        self.db.commit()
        self.bell(LEO, "Signature Required: Separation", req.id)
        self.assertEqual(self.hand_on()["signers"], 0)
        self.assertEqual(self.open_for(SENDER), [])


class OwnAndOtherTests(Base):
    def test_their_own_asks_are_settled_not_sent_on(self):
        own = self.bell(LEO, "Please Sign a Policy", "doc-1", ntype="kb_sign_required")
        self.hand_on()
        self.assertEqual(self.open_for(BACK), [])
        n = self.db.get(N, own)
        self.assertEqual((n.actioned, n.closed_by), (True, LEO))

    def test_a_packet_ask_and_a_shift_request_are_sent_on_once(self):
        self.bell(LEO, "Ready to Verify - Hiring Packet for Em", "ev-1", by="nexus-sign")
        self.bell(LEO, "Shift Request to Approve", "sr-1")
        self.bell(BACK, "Shift Request to Approve", "sr-1")          # they had it already
        self.hand_on()
        titles = sorted(n.title for n in self.open_for(BACK))
        self.assertEqual(titles, ["Ready to Verify - Hiring Packet for Em", "Shift Request to Approve"])

    def test_no_backup_still_settles_theirs(self):
        self.bell(LEO, "Shift Request to Approve", "sr-2")
        out = leaver_asks.hand_on(self.db, self.leo, "", "hr@example.com")
        self.db.commit()
        self.assertEqual(out["settled"], 1)
        self.assertEqual(self.open_for(LEO), [])


if __name__ == "__main__":
    unittest.main()
