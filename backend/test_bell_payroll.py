"""Payroll Ready to Export settles once the period moves on (Neil, 12/10/2026,
bell_settle.py; plan https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt): the
QuickBooks IIF downloaded for the company's whole batch, an Unlock or any
revoked finalization - at the route, and the half-hourly check
(bell_checks/payroll.py) for any other path. Settled = actioned, off the bar,
in the HR contact's Closed list, never deleted; finalizing the last card again
asks again on the same row.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_bell_payroll.py -q
"""
import json
import os
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import main  # noqa: E402,F401 - app import wires the DB
import models  # noqa: E402
import bell_reconcile  # noqa: E402
from routers import timeclock as tc  # noqa: E402

N = models.NexusNotification
CO, OTHER_CO = "bp-co", "bp-co-2"
A, B, X = "bp.ann@greensglobal.com", "bp.ben@greensglobal.com", "bp.xavi@greensglobal.com"
LATE = "bp.lena@greensglobal.com"
HR_EMAIL = "bp.charmi@greensglobal.com"
ADMIN = {"email": "bp.admin@greensglobal.com", "level": 5, "role": "administrator"}
HR_USER = {"email": HR_EMAIL, "level": 4}
MANAGER = {"email": "bp.mgr@greensglobal.com", "level": 3, "role": "manager"}
PS, PE = "2026-09-13", "2026-09-26"
REF = f"payroll-ready:{CO}:{PS}:{PE}"
PDT = 420
_SEQ = [0]


def _p(db, em, kind, local):
    _SEQ[0] += 1
    at = (datetime.strptime(local, "%Y-%m-%dT%H:%M") + timedelta(minutes=PDT)).strftime("%Y-%m-%dT%H:%M:%S")
    db.add(models.TimePunch(id=f"bp-{_SEQ[0]:04d}", employee_email=em, kind=kind, at=at, local_date=local[:10],
                            tz_offset_min=PDT, voided=0, created_at=at, source="web", geo_status="", category=""))


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.db = db = database.SessionLocal()
        self.addCleanup(db.close)
        for m in (models.TimePunch, models.PayrollRate, models.TimeApproval, N, models.HrEntity,
                  models.TimesheetReview):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add(models.HrEntity(id=CO, name="Greens Storage", country="US", hr_contact_email=HR_EMAIL))
        db.add(models.HrEntity(id=OTHER_CO, name="Other Co", country="US"))
        for em, co in ((A, CO), (B, CO), (X, OTHER_CO), (HR_EMAIL, CO), (LATE, CO)):
            db.add(models.NexusEmployee(id=f"emp-{em}", first_name=em.split(".")[1].title(), last_name="Test",
                                        work_email=em, company=co, status="active", deleted_at="", country="US",
                                        manager_email=MANAGER["email"] if em == A else ""))
        for em in (A, B, X, LATE):
            db.add(models.PayrollRate(employee_email=em, pay_type="hourly", hourly_rate=20.0,
                                      overtime_rule="ca", currency="USD"))
        for em in (A, B, X):
            _p(db, em, "in", "2026-09-14T08:00")
            _p(db, em, "out", "2026-09-14T16:00")
        db.commit()

    # helpers
    def finalize(self, em):
        tc.finalize_timecard(tc.FinalizeIn(email=em, start=PS, end=PE, allow_exceptions=True), user=ADMIN, db=self.db)

    def ready_all(self):
        self.finalize(A)
        self.finalize(B)
        rows = self.db.query(N).filter(N.title == "Payroll Ready to Export").all()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].ref_id, REF)
        return rows[0].id

    def row(self, nid):
        self.db.expire_all()
        n = self.db.get(N, nid)
        self.assertIsNotNone(n, "a settled notice is never deleted")
        return n

    def is_open(self, nid):
        return not self.row(nid).actioned

    def assert_settled(self, nid):
        n = self.row(nid)
        self.assertTrue(n.actioned)
        self.assertEqual(n.priority, 0)
        self.assertIn(HR_EMAIL, (n.closed_by or "").split(","))

    def bell(self, title, ref, *, to=HR_EMAIL, action=None):
        n = N(id=str(uuid.uuid4()), type="custom_alert", recipient=to, title=title, body="", ref_id=ref,
              item_name="", requested_by="", action=json.dumps(action) if action else "", actioned=False,
              read_by="", company="", created_at="2026-09-27T10:00:00+00:00", priority=1)
        self.db.add(n)
        self.db.commit()
        return n.id

    def export(self, user=ADMIN, **kw):
        args = dict(start=PS, end=PE, company=CO, email="", approved_only=False, finalized_only=True,
                    create_time="")
        args.update(kw)
        return tc.export_iif(**args, user=user, _su={}, db=self.db)

    def final_row(self, em):
        return (self.db.query(models.TimeApproval)
                .filter(models.TimeApproval.employee_email == em, models.TimeApproval.kind == "final",
                        models.TimeApproval.revoked == 0).first())


class RoutePathTests(Base):
    def test_unlock_settles_it_and_finalizing_again_asks_again_on_the_same_row(self):
        nid = self.ready_all()
        self.assertTrue(self.is_open(nid))
        tc.unfinalize_timecard(tc.FinalizeIn(email=B, start=PS, end=PE, reason="Wrong lunch on Monday"),
                               user=HR_USER, db=self.db)
        self.assert_settled(nid)
        self.finalize(B)
        rows = self.db.query(N).filter(N.title == "Payroll Ready to Export").all()
        self.assertEqual([r.id for r in rows], [nid])     # one row, rewritten in place
        n = self.row(nid)
        self.assertFalse(n.actioned)
        self.assertEqual(n.priority, 1)
        self.assertNotIn(HR_EMAIL, (n.closed_by or "").split(","))

    def test_the_final_row_is_taken_back_only_by_unlock(self):
        nid = self.ready_all()
        with self.assertRaises(HTTPException) as e:      # 12/31/2026: no way around Unlock
            tc.revoke_approval(self.final_row(A).id, user=ADMIN, db=self.db)
        self.assertEqual(e.exception.status_code, 403)
        self.assertTrue(self.is_open(nid))

    def test_revoking_a_manager_approval_does_not(self):
        nid = self.ready_all()
        mgr = models.TimeApproval(id=str(uuid.uuid4()), employee_email=A, period_start=PS, period_end=PE,
                                  worked_min=480, approved_by=MANAGER["email"], approved_at="2026-09-27T00:00:00",
                                  kind="manager", note="")
        self.db.add(mgr)
        self.db.commit()
        tc.revoke_approval(mgr.id, user=ADMIN, db=self.db)
        self.assertTrue(self.is_open(nid))

    def test_the_company_iif_download_settles_it(self):
        nid = self.ready_all()
        self.export()
        self.assert_settled(nid)

    def test_a_partial_or_draft_download_does_not(self):
        nid = self.ready_all()
        self.export(email=A)                          # one person's card
        self.assertTrue(self.is_open(nid))
        self.export(finalized_only=False)             # the -DRAFT preview
        self.assertTrue(self.is_open(nid))
        self.export(company="")                       # no company named
        self.assertTrue(self.is_open(nid))
        self.export(user=MANAGER)                     # a team-scoped file (only Ann)
        self.assertTrue(self.is_open(nid))
        self.export(start="2026-09-27", end="2026-10-10")   # another period
        self.assertTrue(self.is_open(nid))

    def test_only_this_notice_is_settled(self):
        nid = self.ready_all()
        same_ref_other_title = self.bell("Time Sheet Unlocked by HR", REF)
        other_company = self.bell("Payroll Ready to Export", f"payroll-ready:{OTHER_CO}:{PS}:{PE}",
                                  action={"payType": "hourly"})
        open_before = {n.id for n in self.db.query(N).filter(N.actioned == False).all()}  # noqa: E712
        tc.unfinalize_timecard(tc.FinalizeIn(email=B, start=PS, end=PE, reason="Wrong lunch on Monday"),
                               user=HR_USER, db=self.db)
        self.assert_settled(nid)
        self.assertTrue(self.is_open(same_ref_other_title))
        self.assertTrue(self.is_open(other_company))
        # The next step the Unlock rings (the correction round's own notices)
        # and every other open notice stay open.
        still = {n.id for n in self.db.query(N).filter(N.actioned == False).all()}  # noqa: E712
        self.assertEqual(open_before - still, {nid})


class CheckTests(Base):
    def check(self, nid):
        import bell_checks.payroll as bp
        return bp._payroll_ready(self.db, self.row(nid), {})

    def test_a_ready_period_is_still_owed(self):
        nid = self.ready_all()
        self.assertIs(self.check(nid), True)
        bell_reconcile.reconcile(self.db)
        self.assertTrue(self.is_open(nid))

    def test_a_finalization_revoked_by_a_bulk_write_is_settled_by_the_pass(self):
        nid = self.ready_all()
        self.db.query(models.TimeApproval).filter(models.TimeApproval.employee_email == B,
                                                  models.TimeApproval.kind == "final").update({"revoked": 1})
        self.db.commit()
        self.assertIs(self.check(nid), False)
        out = bell_reconcile.reconcile(self.db)
        self.assertEqual(out.get("payroll_ready"), 1)
        self.assert_settled(nid)

    def test_a_card_that_joined_the_period_unfinalized_is_settled(self):
        nid = self.ready_all()
        _p(self.db, LATE, "in", "2026-09-20T08:00")
        _p(self.db, LATE, "out", "2026-09-20T12:00")
        self.db.commit()
        self.assertIs(self.check(nid), False)

    def test_cannot_tell_answers_none(self):
        no_pay_type = self.bell("Payroll Ready to Export", REF)
        self.assertIsNone(self.check(no_pay_type))
        bad_ref = self.bell("Payroll Ready to Export", "payroll-ready:nonsense", action={"payType": "hourly"})
        self.assertIsNone(self.check(bad_ref))
        nobody = self.bell("Payroll Ready to Export", f"payroll-ready:empty-co:{PS}:{PE}",
                           action={"payType": "hourly"})
        self.assertIsNone(self.check(nobody))
        bell_reconcile.reconcile(self.db)
        for nid in (no_pay_type, bad_ref, nobody):
            self.assertTrue(self.is_open(nid))

    def test_an_old_notice_without_ref_is_left(self):
        old = self.bell("Payroll Ready to Export", "", action={"payType": "hourly"})
        bell_reconcile.reconcile(self.db)
        self.assertTrue(self.is_open(old))


if __name__ == "__main__":
    unittest.main()
