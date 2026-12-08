"""India pays from Nexus starting with December 2026 (Neil, 12/08/2026:
"close November. December will be the first invoiced month").

1. An India pay period that ended before 12/01/2026 was paid outside Nexus:
   it never asks an approver, and HR closes it out with "Paid outside Nexus"
   (timesheet_review.close_out_outside_nexus, closeout_india_periods.py).
2. A closed-out period drafts no contractor invoice and uses no invoice
   number; a month closed out while the person was Full Time keeps its own
   figures after they become a Contractor (it never re-prices under the
   India Contractor policy).
3. An India period that ends on or after 12/01/2026 is reviewed and signed
   like anyone's (the lists show it), and close-out refuses it.

On test_timesheet_review's real-engine fixture (same throwaway database):
    python -m pytest test_india_closeout_and_review.py -q
"""
import unittest
from datetime import date, timedelta

from test_timesheet_review import ReviewCase, EMP, MGR, HR, ENTITY, _tmp_db  # noqa: F401  (sets DATABASE_URL first)

from fastapi import HTTPException  # noqa: E402

import closeout_india_periods as closeout  # noqa: E402
import models  # noqa: E402
import timesheet_review as tsr  # noqa: E402
from routers import contractor_invoices as ci  # noqa: E402
from routers import timeclock  # noqa: E402

OCT = ("2026-10-01", "2026-10-31")
NOV = ("2026-11-01", "2026-11-30")
DEC = ("2026-12-01", "2026-12-31")
HR_USER = {"email": HR, "role": "owner", "level": 5}


class _India(ReviewCase):
    """EMP works in India on a monthly fee, with a day worked in October,
    November and December."""
    employment_type = "full_time"

    def setUp(self):
        super().setUp()
        for m in (models.ContractorInvoice, models.NexusNotification, models.TimePunch):
            self.db.query(m).delete()
        emp = self._emp()
        emp.country = "IN"
        emp.employment_type = self.employment_type
        emp.contractor = {"invoice_next_number": 7, "invoice_description": "IT Development"}
        self.db.add(models.PayrollRate(employee_email=EMP, pay_type="fixed", monthly_salary=58725.0,
                                       overtime_rule="none", currency="INR"))
        for day in ("2026-10-06", "2026-11-03", "2026-12-02"):
            self._punch(day, "in", "04:00:00")
            self._punch(day, "out", "13:00:00")
        self.db.commit()

    def _emp(self):
        return self.db.query(models.NexusEmployee).filter_by(work_email=EMP).first()

    def _invoices(self):
        self.db.expire_all()
        return self.db.query(models.ContractorInvoice).filter(models.ContractorInvoice.employee_email == EMP).all()


class TheDate(_India):
    def test_december_2026_is_the_first_india_month_in_nexus(self):
        self.assertEqual(tsr.REVIEW_INDIA_FROM, "2026-12-01")
        self.assertTrue(tsr.outside_review(self.db, EMP, end=NOV[1]))
        self.assertFalse(tsr.outside_review(self.db, EMP, end=DEC[1]))
        self.assertEqual(tsr.outside_nexus_before(self.db, EMP), "2026-12-01")

    def test_with_no_period_it_answers_for_the_person(self):
        # A date is set, so the person IS reviewed - each period is asked about on its own.
        self.assertFalse(tsr.outside_review(self.db, EMP))
        prev, tsr.REVIEW_INDIA_FROM = tsr.REVIEW_INDIA_FROM, ""
        try:
            self.assertTrue(tsr.outside_review(self.db, EMP))
            self.assertTrue(tsr.outside_review(self.db, EMP, end=DEC[1]))
        finally:
            tsr.REVIEW_INDIA_FROM = prev

    def test_everyone_else_is_unchanged(self):
        self._emp().country = "US"
        self.db.commit()
        self.assertFalse(tsr.outside_review(self.db, EMP, end=NOV[1]))
        self.assertEqual(tsr.outside_nexus_before(self.db, EMP), tsr.OUTSIDE_NEXUS_BEFORE)

    def test_the_old_switch_still_reviews_every_india_period(self):
        prev, tsr.REVIEW_INDIA = tsr.REVIEW_INDIA, True
        try:
            self.assertFalse(tsr.outside_review(self.db, EMP, end=NOV[1]))
            self.assertEqual(tsr.outside_nexus_before(self.db, EMP), tsr.OUTSIDE_NEXUS_BEFORE)
        finally:
            tsr.REVIEW_INDIA = prev


class TheReviewLists(ReviewCase):
    """The approver's lists, on the person's last closed period whatever today
    is: the date is moved to either side of that period's last day."""

    def setUp(self):
        super().setUp()
        self.ls, self.le, _pt = tsr.last_closed_period(self.db, EMP)
        self.db.query(models.TimePunch).delete()
        self._punch(self.ls, "in", "16:00:00")
        self._punch(self.ls, "out", "20:00:00")
        self.db.query(models.NexusEmployee).filter_by(work_email=EMP).first().country = "IN"
        self.db.commit()
        self._from = tsr.REVIEW_INDIA_FROM

    def tearDown(self):
        tsr.REVIEW_INDIA_FROM = self._from
        super().tearDown()

    def _after(self):
        tsr.REVIEW_INDIA_FROM = (date.fromisoformat(self.le) + timedelta(days=1)).isoformat()

    def test_a_period_that_ended_before_the_date_asks_nobody(self):
        self._after()
        self.assertNotIn(EMP, [x["employeeEmail"] for x in tsr.not_reviewed(self.db, MGR)])

    def test_a_period_that_ends_on_the_date_is_reviewed(self):
        tsr.REVIEW_INDIA_FROM = self.le
        rows = [x for x in tsr.not_reviewed(self.db, MGR) if x["employeeEmail"] == EMP]
        self.assertEqual([(x["periodStart"], x["periodEnd"]) for x in rows], [(self.ls, self.le)])

    def test_a_submitted_sheet_follows_its_period_too(self):
        tsr.REVIEW_INDIA_FROM = self.le
        tsr.submit(self.db, EMP, self.ls)
        self.db.commit()
        self.assertIn(EMP, [r.employee_email for r in tsr.waiting_on(self.db, MGR)])
        self._after()
        self.assertNotIn(EMP, [r.employee_email for r in tsr.waiting_on(self.db, MGR)])


class CloseOut(_India):
    def test_november_is_closed_out_as_paid_outside_nexus(self):
        out = tsr.close_out_outside_nexus(self.db, EMP, NOV[0], HR)
        self.db.commit()
        self.assertEqual(out.status, "completed")
        self.assertEqual(out.rounds[-1]["action"], "finalized_unsigned")
        self.assertEqual(out.rounds[-1]["note"], "Paid outside Nexus")
        self.assertTrue(timeclock._finalized_row(self.db, EMP, *NOV))
        note = self.db.query(models.TimeApproval).filter(
            models.TimeApproval.employee_email == EMP, models.TimeApproval.kind == "manager",
            models.TimeApproval.revoked == 0, models.TimeApproval.period_start == NOV[0]).first().note
        self.assertIn("Paid outside Nexus", note)
        # A second run is a no-op.
        self.assertIsNone(tsr.close_out_outside_nexus(self.db, EMP, NOV[0], HR))

    def test_december_keeps_its_review_and_signature(self):
        with self.assertRaises(HTTPException) as ctx:
            tsr.close_out_outside_nexus(self.db, EMP, DEC[0], HR)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("ended before 12/01/2026", ctx.exception.detail)
        self.assertFalse(timeclock._finalized_row(self.db, EMP, *DEC))

    def test_someone_outside_india_keeps_the_10_04_line(self):
        self._emp().country = "US"
        self.db.commit()
        with self.assertRaises(HTTPException) as ctx:
            tsr.close_out_outside_nexus(self.db, EMP, NOV[0], HR)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("ended before 10/04/2026", ctx.exception.detail)
        self.assertFalse(timeclock._finalized_row(self.db, EMP, *NOV))

    def test_only_hr_closes_out(self):
        with self.assertRaises(HTTPException) as ctx:
            tsr.close_out_outside_nexus(self.db, EMP, NOV[0], MGR)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertFalse(timeclock._finalized_row(self.db, EMP, *NOV))

    def test_a_month_closed_as_full_time_never_reprices_once_they_are_a_contractor(self):
        before = timeclock._fixed_card(self.db, EMP, NOV[0])
        self.assertNotIn("indiaPolicy", before)
        tsr.close_out_outside_nexus(self.db, EMP, NOV[0], HR)
        self.db.commit()
        self._emp().employment_type = "contractor"
        self.db.commit()
        after = timeclock._fixed_card(self.db, EMP, NOV[0])
        self.assertNotIn("indiaPolicy", after)             # November keeps the rules it was closed under
        for k in ("totalPay", "deduction", "missedFullDays", "missedHalfDays"):
            self.assertEqual(after["totals"][k], before["totals"][k], k)
        # December, still open, is the contractor's first month under the policy.
        self.assertIn("indiaPolicy", timeclock._fixed_card(self.db, EMP, DEC[0]))
        self.assertEqual(self._invoices(), [])

    def test_the_script_plans_october_and_november_and_never_december(self):
        self.assertEqual([p[:3] for p in closeout.plan(self.db)], [(EMP, *OCT), (EMP, *NOV)])
        said = []
        self.assertEqual(closeout.run(self.db, HR, say=said.append), (0, 0))            # a dry run writes nothing
        self.assertFalse(timeclock._finalized_row(self.db, EMP, *NOV))
        self.assertEqual(closeout.run(self.db, HR, apply=True, say=said.append), (2, 0))
        self.assertTrue(timeclock._finalized_row(self.db, EMP, *OCT))
        self.assertTrue(timeclock._finalized_row(self.db, EMP, *NOV))
        self.assertFalse(timeclock._finalized_row(self.db, EMP, *DEC))
        self.assertEqual(closeout.plan(self.db), [])
        self.assertIn("Closed out 2, skipped 0.", said)

    def test_the_script_leaves_everyone_outside_india_alone(self):
        self._emp().country = "US"
        self.db.commit()
        self.assertEqual(closeout.plan(self.db), [])

    def test_the_script_can_be_limited_to_named_people(self):
        self.assertEqual(closeout.plan(self.db, only={"someone.else@greensglobal.com"}), [])
        self.assertEqual(len(closeout.plan(self.db, only={EMP})), 2)

    def test_a_refused_period_is_skipped_and_the_rest_go_through(self):
        said = []
        # The HR person's own time sheet is never theirs to close: run as EMP, every period is refused.
        self.assertEqual(closeout.run(self.db, EMP, apply=True, say=said.append), (0, 2))
        self.assertFalse(timeclock._finalized_row(self.db, EMP, *NOV))
        self.assertTrue(any("SKIPPED: Only HR" in line for line in said))


class NoInvoiceForAClosedOutPeriod(_India):
    employment_type = "contractor"

    def test_a_closed_out_contractor_month_drafts_no_invoice_and_keeps_the_number(self):
        tsr.close_out_outside_nexus(self.db, EMP, NOV[0], HR)
        self.db.commit()
        self.assertTrue(timeclock._finalized_row(self.db, EMP, *NOV))
        self.assertEqual(self._invoices(), [])
        self.assertEqual(self._emp().contractor["invoice_next_number"], 7)
        self.assertFalse(self.db.query(models.NexusNotification).filter(
            models.NexusNotification.title.like("Contractor Invoice%")).all())

    def test_an_ordinary_finalize_still_drafts_one(self):
        timeclock.finalize_timecard(timeclock.FinalizeIn(email=EMP, start=NOV[0], end=NOV[1], allow_exceptions=True),
                                    user=HR_USER, db=self.db)
        inv = self._invoices()
        self.assertEqual([(i.number, i.status) for i in inv], [(7, "draft")])
        self.assertEqual(self._emp().contractor["invoice_next_number"], 8)

    def test_the_switch_is_off_again_after_a_close_out_that_fails(self):
        with self.assertRaises(HTTPException):
            tsr.close_out_outside_nexus(self.db, EMP, DEC[0], HR)
        self.assertFalse(ci._NO_DRAFT.get())
        with ci.no_draft():
            self.assertTrue(ci._NO_DRAFT.get())
        self.assertFalse(ci._NO_DRAFT.get())


if __name__ == "__main__":
    unittest.main()
