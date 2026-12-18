"""
Close & Finalize Early (Neil, 12/16/2026): someone who leaves or is suspended
mid-period has their Time Sheet closed on the last day worked - by the
manager side or HR, any time, for any reason - then printed and signed on
paper, sent for signature, or (HR only) finalized now without a signature.

    python -m unittest test_timesheet_close_early
"""
import unittest

from test_timesheet_review_matrix import MatrixCase, EMP, MGR, HR, OTHER

import auth  # noqa: E402
import models  # noqa: E402
import timesheet_due  # noqa: E402
import timesheet_review as tsr  # noqa: E402
from routers import timeclock  # noqa: E402

URL = "/timesheet-review/close-early"
PERSONAL = "erin.home@example.com"


class CloseEarlyTests(MatrixCase):
    def setUp(self):
        super().setUp()
        self.today = timeclock._employee_today(self.db, EMP)
        self.cs, self.ce, _pt = tsr.period_for(self.db, EMP, self.today)
        self.db.query(models.TimePunch).delete()
        self._punch(self.cs, "in", "08:00:00")
        self._punch(self.cs, "out", "12:00:00")
        emp = self.db.query(models.NexusEmployee).filter_by(work_email=EMP).first()
        emp.personal_email = PERSONAL
        self.db.commit()

    def _post(self, actor, **kw):
        self._as(actor)
        body = {"email": EMP, "start": self.cs, "through": self.cs, "reason": "leaving", "how": "paper", **kw}
        return self.client.post(URL, json=body)

    def _cur(self):
        self.db.expire_all()
        return tsr.active_review(self.db, EMP, self.cs)

    def test_manager_closes_to_sign_on_paper_then_hr_closes_it_off(self):
        st = tsr.state_for(self.db, EMP, self.cs, MGR, True)
        self.assertTrue(st["closeEarly"])
        self.assertEqual(st["closeEarly"]["lastWorked"], self.cs)
        self.assertEqual(st["closeEarly"]["personalEmail"], PERSONAL)
        r = self._post(MGR, note="Final check by mail")
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual(out["status"], "signing")
        self.assertEqual(out["closedEarly"]["through"], self.cs)
        self.assertEqual(out["closedEarly"]["how"], "paper")
        self.assertEqual(out["closedEarly"]["reason"], "Leaving the company")
        rv = self._cur()
        self.assertEqual(rv.sign_request_id, "")          # nothing to sign in Nexus
        self.assertEqual(rv.agreed_by, MGR)
        self.assertEqual(rv.period_end, self.ce)          # the period keeps its own dates
        # HR hears (they close off the paper copy); the employee is not asked to sign.
        self.assertTrue(self.db.query(models.NexusNotification).filter_by(
            recipient=HR, title="Time Sheet Closed Early").first())
        self.assertEqual(timesheet_due.unsigned(self.db, EMP), [])
        # It prints, and the log says what happened.
        self._as(MGR)
        self.assertEqual(self.client.get("/timesheet-review/print",
                                         params={"email": EMP, "start": self.cs}).status_code, 200)
        self.assertTrue(any("Closed early and approved" in line for line in tsr.approval_log(self.db, rv)))
        # HR closes it off at once - no wait, the period is not over.
        self._as(HR)
        r = self.client.post("/timesheet-review/signed-on-paper",
                             json={"email": EMP, "start": self.cs, "confirmed": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._cur().status, "completed")
        self.assertTrue(timeclock._finalized_row(self.db, EMP, self.cs, self.ce))

    def test_send_for_signature_to_the_personal_email(self):
        self.assertEqual(self._post(MGR, how="email", to="someone@else.com").status_code, 422)
        r = self._post(MGR, how="email", to=PERSONAL)
        self.assertEqual(r.status_code, 200, r.text)
        rv = self._cur()
        party = self._parties(rv.sign_request_id)["employee"]
        self.assertEqual((party.email, party.kind), (PERSONAL, "external"))
        self.assertEqual(r.json()["closedEarly"]["sentTo"], PERSONAL)
        self._sign(party)
        self.db.expire_all()
        self.assertEqual(self._cur().status, "completed")
        self.assertTrue(timeclock._finalized_row(self.db, EMP, self.cs, self.ce))

    def test_hr_finalizes_now_without_a_signature(self):
        self.assertEqual(self._post(MGR, how="none").status_code, 403)
        self.assertIsNone(self._cur())
        r = self._post(HR, how="none", reason="Suspended pending review")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._cur().status, "completed")
        self.assertTrue(timeclock._finalized_row(self.db, EMP, self.cs, self.ce))
        self.assertEqual(r.json()["closedEarly"]["reason"], "Suspended pending review")

    def test_refusals(self):
        self.assertEqual(self._post(MGR, reason=" ").status_code, 422)
        self.assertEqual(self._post(MGR, how="fax").status_code, 422)
        self.assertEqual(self._post(EMP).status_code, 403)              # never your own
        self.assertIn(self._post(OTHER).status_code, (403, 404))         # not their person
        if self.today < self.ce:                                         # a day not here yet
            self.assertEqual(self._post(MGR, through=self.ce).status_code, 422)
        # Time after the last day worked has to go, or the day moves.
        if self.today > self.cs:
            later = self.today
            self._punch(later, "in", "01:00:00")
            self._punch(later, "out", "02:00:00")
            self.db.commit()
            r = self._post(MGR)
            self.assertEqual(r.status_code, 409, r.text)
            self.assertIn("after", r.json()["detail"])
        # A period that is over goes through Review & Approve as usual.
        r = self._post(MGR, start=self.ps, through=self.ps)
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIsNone(self._cur())

    def test_twice_is_refused(self):
        self.assertEqual(self._post(MGR).status_code, 200)
        r = self._post(MGR)
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIsNone(tsr.state_for(self.db, EMP, self.cs, MGR, True).get("closeEarly"))

    def test_a_later_clock_in_sends_it_back_to_the_manager(self):
        """The 12/17/2026 review: a clock-in after the last day worked, before
        the time sheet is final, is a change after approval - the hourly card
        counts every punch, so the approved hours were no longer the hours to
        be paid. The whole period opens again and goes back to the manager."""
        self.assertEqual(self._post(MGR).status_code, 200)
        later = self.ce
        tsr.after_live_punch(self.db, EMP, later)
        tsr.after_live_punch(self.db, EMP, later)
        self.db.commit()
        rv = self._cur()
        self.assertEqual(rv.status, "with_manager")
        self.assertEqual(tsr.closed_through(self.db, EMP, self.cs), "", "the early close has ended")
        told = self.db.query(models.NexusNotification).filter_by(title="Time After a Closed Time Sheet").all()
        self.assertEqual({n.recipient for n in told}, {HR})
        back = self.db.query(models.NexusNotification).filter_by(title="Time Sheet Back for Review").all()
        self.assertEqual({n.recipient for n in back}, {MGR})
        # The manager closes it again on the new last day worked.
        self.assertEqual(self._post(MGR, through=self.today).status_code, 200)

    def test_a_later_clock_in_after_it_is_final_is_told_once(self):
        self.assertEqual(self._post(HR, how="none").status_code, 200)
        tsr.after_live_punch(self.db, EMP, self.ce)
        tsr.after_live_punch(self.db, EMP, self.ce)
        self.db.commit()
        self.assertEqual(self._cur().status, "completed")
        rows = self.db.query(models.NexusNotification).filter_by(title="Time After a Closed Time Sheet").all()
        self.assertEqual({n.recipient for n in rows}, {HR, MGR})

    def test_paper_is_not_closed_off_over_time_added_after_it(self):
        """The 12/17/2026 review: HR's Signed on Paper wrote the manager's
        approval and the final row at hours the manager never approved."""
        self.assertEqual(self._post(MGR).status_code, 200)
        self._punch(self.cs, "in", "13:00:00")      # time added without the live clock-in's notice
        self._punch(self.cs, "out", "15:00:00")
        self.db.commit()
        self._as(HR)
        r = self.client.post("/timesheet-review/signed-on-paper", json={"email": EMP, "start": self.cs, "confirmed": True})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("Time was added after", r.json()["detail"])
        self.assertFalse(timeclock._finalized_row(self.db, EMP, self.cs, self.ce))

    def test_a_supervisor_on_file_cannot_close_and_approve(self):
        """The 12/17/2026 review: Close & Finalize Early approves, so it takes
        Review & Approve's own gate - Manager and up, or an HR editor grant."""
        self.db.query(models.NexusRole).filter(models.NexusRole.email == MGR).delete(synchronize_session=False)
        self.db.add(models.NexusRole(email=MGR, role="supervisor", assigned_by="test"))
        self.db.commit()
        auth.invalidate_role_cache()
        r = self._post(MGR)
        self.assertEqual(r.status_code, 401, r.text)
        self.assertIsNone(self._cur())

    def test_unlock_opens_the_whole_period_again(self):
        self.assertEqual(self._post(HR, how="none").status_code, 200)
        self.assertEqual(tsr.closed_through(self.db, EMP, self.cs), self.cs)
        timeclock.unfinalize_timecard(timeclock.FinalizeIn(email=EMP, start=self.cs, end=self.ce,
                                                           reason="Back from suspension"),
                                      user={"email": HR, "level": 4}, db=self.db)
        self.db.expire_all()
        self.assertEqual(tsr.closed_through(self.db, EMP, self.cs), "")

    def test_salaried_days_after_the_last_day_are_not_paid(self):
        self.db.add(models.PayrollRate(employee_email=EMP, pay_type="fixed", monthly_salary=3100, currency="USD"))
        self.db.commit()
        s, e, pt = tsr.period_for(self.db, EMP, self.today)
        self.assertEqual(pt, "fixed")
        self.db.query(models.TimePunch).delete()
        self._punch(s, "in", "08:00:00")
        self._punch(s, "out", "16:00:00")
        self.db.commit()
        full = timeclock._fixed_card(self.db, EMP, s)["salaryForPeriod"]
        tsr.close_early(self.db, EMP, s, HR, through=s, reason="leaving", how="paper")
        self.db.expire_all()
        card = timeclock._fixed_card(self.db, EMP, s)
        self.assertLess(card["salaryForPeriod"], full / 2)
        after = [d for d in card["fixedDays"] if d["date"] > s] if "fixedDays" in card else []
        self.assertTrue(after and all(d["status"] == "after_last_day" and d["deduct"] == 0 for d in after))


if __name__ == "__main__":
    unittest.main()
