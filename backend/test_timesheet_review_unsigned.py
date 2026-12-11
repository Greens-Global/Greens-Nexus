"""
HR's Finalize Without Employee Signature (Oct 17) - the way out for an
employee who never signs (left the company, unreachable), so the period still
finalizes and reaches payroll's finalized-only IIF and approved-only exports.

    python -m unittest test_timesheet_review_unsigned
"""
import unittest
from datetime import datetime, timedelta, timezone

from test_timesheet_review_matrix import MatrixCase, EMP, MGR, HR, OTHER

import models  # noqa: E402
import timesheet_review as tsr  # noqa: E402
from routers import timeclock  # noqa: E402

URL = "/timesheet-review/finalize-unsigned"


class FinalizeUnsignedTests(MatrixCase):
    def _age(self, days):
        """Pretend the card went to the employee `days` days ago."""
        r = self._rv()
        old = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
        r.rounds = [{**e, "at": old} for e in (r.rounds or [])]
        self.db.commit()

    def _leave(self):
        emp = self.db.query(models.NexusEmployee).filter_by(work_email=EMP).first()
        emp.status = "inactive"
        self.db.commit()

    def _post(self, actor, reason="Left the company, never signed"):
        self._as(actor)
        return self.client.post(URL, json={"email": EMP, "start": self.ps, "reason": reason})

    def _assert_finalized(self, approver):
        self.db.expire_all()
        self.assertEqual(self._status(), "completed")
        self.assertTrue(timeclock._finalized_row(self.db, EMP, self.ps, self.pe))
        rows = self.db.query(models.TimeApproval).filter_by(employee_email=EMP, period_start=self.ps,
                                                            period_end=self.pe, revoked=0).all()
        kinds = {a.kind: a for a in rows}
        self.assertNotIn("employee_sign", kinds)          # nobody pretends they signed
        self.assertEqual(kinds["manager"].approved_by, approver)
        self.assertIn("without the employee's signature", kinds["manager"].note)
        # Payroll's approved-only export now counts them.
        self.assertIn(EMP, timeclock._approved_emails(self.db, [], self.ps, self.pe))

    def test_active_employee_waits_then_hr_finalizes(self):
        self._to("signing")
        req_id = self._rv().sign_request_id
        r = self._post(HR)
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("has until", r.json()["detail"])
        self._age(tsr.UNSIGNED_WAIT_DAYS + 1)
        r = self._post(HR)
        self.assertEqual(r.status_code, 200, r.text)
        self._assert_finalized(MGR)                       # the manager's approval stands
        req = self.db.query(models.HrSignRequest).filter_by(id=req_id).first()
        self.assertEqual(req.status, "voided")
        log = tsr.approval_log(self.db, self._rv())
        self.assertTrue(any(line.startswith("Approved by") for line in log), log)
        self.assertTrue(any("Finalized without the employee's signature" in line for line in log), log)
        self.assertTrue(self.db.query(models.NexusNotification).filter_by(
            recipient=MGR, title="Time Sheet Finalized by HR").first())

    def test_hr_edited_card_waiting_for_resign(self):
        self._to("approved")
        self.assertEqual(self._post(HR).status_code, 409)
        self._age(tsr.UNSIGNED_WAIT_DAYS + 1)
        self.assertEqual(self._post(HR).status_code, 200)
        self._assert_finalized(MGR)

    def test_active_employee_not_yet_approved_is_refused(self):
        for state in ("not_submitted", "with_manager", "with_employee"):
            with self.subTest(state=state):
                self._fresh()
                self._to(state)
                r = self._post(HR)
                self.assertEqual(r.status_code, 409, r.text)
                self.assertIn("manager approves", r.json()["detail"])

    def test_someone_who_left_is_finalized_from_any_open_state(self):
        for state in ("not_submitted", "with_manager", "with_employee", "signing", "approved", "correcting"):
            with self.subTest(state=state):
                self._fresh()
                self._to(state)
                self._leave()
                st = tsr.state_for(self.db, EMP, self.ps, HR, True)
                self.assertTrue(st["canFinalizeUnsigned"], st.get("finalizeUnsignedBlocker"))
                self.assertTrue(st["employeeLeft"])
                r = self._post(HR)
                self.assertEqual(r.status_code, 200, r.text)
                approved = state in ("signing", "approved")
                self._assert_finalized(MGR if approved else HR)

    def test_only_hr(self):
        self._to("signing")
        self._leave()
        for actor in (EMP, MGR, OTHER):
            with self.subTest(actor=actor):
                self.assertEqual(self._post(actor).status_code, 403)
                self.assertFalse(tsr.state_for(self.db, EMP, self.ps, actor, actor != EMP)
                                 .get("canFinalizeUnsigned"))
        self.assertEqual(self._status(), "signing")

    def test_reason_required(self):
        self._to("signing")
        self._leave()
        self.assertEqual(self._post(HR, reason="  ").status_code, 422)
        self.assertEqual(self._status(), "signing")

    def test_unresolved_punches_block_until_fixed(self):
        self._leave()
        self._punch(self.pe, "in", "16:00:00")            # a clock-in with no clock-out
        self.db.commit()
        r = self._post(HR)
        self.assertEqual(r.status_code, 409, r.text)
        self.assertFalse(timeclock._finalized_row(self.db, EMP, self.ps, self.pe))

    def test_twice_and_unlock_round_trip(self):
        self._to("signing")
        self._leave()
        self.assertEqual(self._post(HR).status_code, 200)
        r = self._post(HR)
        self.assertEqual(r.status_code, 409)
        self.assertIn("already finalized", r.json()["detail"])
        # HR's Unlock still works, and the period can be finalized again.
        timeclock.unfinalize_timecard(timeclock.FinalizeIn(email=EMP, start=self.ps, end=self.pe, reason="Wrong lunch on Monday"),
                                      user={"email": HR, "level": 4}, db=self.db)
        self.assertEqual(self._status(), "correcting")
        self.assertEqual(self._post(HR).status_code, 200)
        self._assert_finalized(HR)

    def test_finalize_clears_the_signature_required_notice(self):
        """12/10/2026: the envelope's "Signature Required" bar stayed on the
        employee's screen after HR finalized the period."""
        self._to("signing")
        req_id = self._rv().sign_request_id
        bar = self.db.query(models.NexusNotification).filter_by(recipient=EMP, ref_id=req_id).first()
        self.assertIsNotNone(bar)
        self.assertFalse(bar.actioned)
        self._age(tsr.UNSIGNED_WAIT_DAYS + 1)
        self.assertEqual(self._post(HR).status_code, 200)
        self.db.expire_all()
        self.assertTrue(self.db.query(models.NexusNotification).filter_by(recipient=EMP, ref_id=req_id).first().actioned)
        # The manager's "Finalized by HR" is news, not a request: never the bar.
        fyi = self.db.query(models.NexusNotification).filter_by(recipient=MGR, title="Time Sheet Finalized by HR").first()
        self.assertEqual(fyi.priority or 0, 0)


class SignedOnPaperTests(MatrixCase):
    """Neil, 12/10/2026: HR closes off a signing request after the wait, on
    the assumption it was signed on paper - but only once HR confirms it."""
    URL = "/timesheet-review/signed-on-paper"

    def _age(self, days):
        r = self._rv()
        old = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
        r.rounds = [{**e, "at": old} for e in (r.rounds or [])]
        self.db.commit()

    def _post(self, actor, confirmed=True, note="In the Austin office binder"):
        self._as(actor)
        return self.client.post(self.URL, json={"email": EMP, "start": self.ps, "confirmed": confirmed, "note": note})

    def test_needs_confirmation(self):
        self._to("signing")
        self._age(tsr.UNSIGNED_WAIT_DAYS + 1)
        r = self._post(HR, confirmed=False)
        self.assertEqual(r.status_code, 422, r.text)
        self.assertIn("signed this time sheet on paper", r.json()["detail"])
        self.assertEqual(self._status(), "signing")

    def test_waits_like_finalize_unsigned(self):
        self._to("signing")
        r = self._post(HR)
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("has until", r.json()["detail"])
        self.assertEqual(self._status(), "signing")

    def test_only_hr(self):
        self._to("signing")
        self._age(tsr.UNSIGNED_WAIT_DAYS + 1)
        for actor in (EMP, MGR, OTHER):
            with self.subTest(actor=actor):
                self.assertEqual(self._post(actor).status_code, 403)
        self.assertEqual(self._status(), "signing")

    def test_closes_it_off_and_clears_every_notice(self):
        self._to("signing")
        req_id = self._rv().sign_request_id
        self._age(tsr.UNSIGNED_WAIT_DAYS + 1)
        r = self._post(HR)
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        self.assertEqual(self._status(), "completed")
        self.assertTrue(timeclock._finalized_row(self.db, EMP, self.ps, self.pe))
        self.assertIn(EMP, timeclock._approved_emails(self.db, [], self.ps, self.pe))
        rv = self._rv()
        last = rv.rounds[-1]
        self.assertEqual((last["action"], last["by"]), ("signed_on_paper", HR))
        self.assertIn("In the Austin office binder", last["note"])
        kinds = {a.kind: a for a in self.db.query(models.TimeApproval).filter_by(
            employee_email=EMP, period_start=self.ps, period_end=self.pe, revoked=0).all()}
        self.assertNotIn("employee_sign", kinds)          # HR's word, not a signature Nexus holds
        self.assertEqual(kinds["manager"].approved_by, MGR)
        self.assertIn("Signed on paper - confirmed by", kinds["manager"].note)
        self.assertEqual(self.db.query(models.HrSignRequest).filter_by(id=req_id).first().status, "voided")
        # Nothing about the period still asks anyone for anything.
        self.assertTrue(self.db.query(models.NexusNotification).filter_by(recipient=EMP, ref_id=req_id).first().actioned)
        import timesheet_due
        self.assertEqual(timesheet_due.unsigned(self.db, EMP), [])
        log = tsr.approval_log(self.db, rv)
        self.assertTrue(any("Signed by the employee on paper - confirmed by" in line for line in log), log)
        fyi = self.db.query(models.NexusNotification).filter_by(recipient=MGR, title="Time Sheet Signed on Paper").first()
        self.assertIsNotNone(fyi)
        self.assertEqual(fyi.priority or 0, 0)
        # Once only.
        self.assertEqual(self._post(HR).status_code, 409)



class ReviewNoticeCheckTests(MatrixCase):
    """12/10/2026 (bell_reconcile): a Time Sheet review notice whose side no
    longer owes a move is settled by the half-hourly check."""

    def _open(self, who, title):
        self.db.expire_all()
        return [n for n in self.db.query(models.NexusNotification).filter_by(recipient=who, title=title).all()
                if not n.actioned]

    def test_sent_back_settles_the_reviewers_ask_and_keeps_the_employees(self):
        import bell_reconcile
        self._to("with_manager")
        self.assertTrue(self._open(MGR, "Time Sheet to Review"))
        tsr.send_back(self.db, self._rv(), MGR, "Check Monday")
        bell_reconcile.reconcile(self.db)
        self.assertFalse(self._open(MGR, "Time Sheet to Review"))
        self.assertTrue(self._open(EMP, "Time Sheet Sent Back"))

    def test_signed_settles_everything_about_the_period(self):
        import bell_reconcile
        self._to("signing")
        req_id = self._rv().sign_request_id
        party = self.db.query(models.HrSignParty).filter_by(request_id=req_id, email=EMP).first()
        bar = self.db.query(models.NexusNotification).filter_by(recipient=EMP, ref_id=req_id).first()
        self.assertFalse(bar.actioned)
        party.status = "signed"            # the hook: their own ask is done at once
        self.db.commit()
        self.db.expire_all()
        self.assertTrue(self.db.get(models.NexusNotification, bar.id).actioned)
        bell_reconcile.reconcile(self.db)
        open_ = [n for n in self.db.query(models.NexusNotification).filter_by(recipient=EMP).all()
                 if not n.actioned and n.priority == 1]
        self.assertEqual(open_, [])

if __name__ == "__main__":
    unittest.main()
