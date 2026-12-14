"""Mark Out (Neil, 12/13/2026): a manager or HR marks someone sick or away
for a day, some days or a few hours, and it is final.

Neil's calls: it is approved at once (Late and the no-show scan stop counting
the person); with Second Approval By HR it does NOT go on to HR - HR gets a
copy; only managers and HR may do it; and it never pays - no leave punch is
written ("Time off should never pay itself out without manually putting it
in").

    python -m pytest test_timeoff_mark_out.py
"""
import os
import unittest
from unittest import mock

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient

import auth
import cache
import database
import main
import models
import routers.timeclock as timeclock

models.Base.metadata.create_all(bind=database.engine)

EMP = "mo.emp@greensglobal.com"        # reports to MGR
MGR = "mo.mgr@greensglobal.com"        # EMP's manager (level 3)
OTHER = "mo.other@greensglobal.com"    # a manager with nobody under them
CLERK = "mo.clerk@greensglobal.com"    # plain employee, no grant
HRG = "mo.hrg@greensglobal.com"        # plain employee with an HR editor grant
HRC = "mo.hrc@greensglobal.com"        # HR contact of CO
ADM = "mo.adm@greensglobal.com"        # administrator, MGR's manager
CO, GRANT = "co-markout-test", "grant-markout-ed"
DAY = "2026-11-16"
ALL = (EMP, MGR, OTHER, CLERK, HRG, HRC, ADM)


class MarkOutTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._cleanup()
        db = database.SessionLocal()
        try:
            db.add(models.HrEntity(id=CO, name="Mark Out Co", hr_contact_email=HRC))
            for em, mgr in ((EMP, MGR), (MGR, ADM), (OTHER, ADM), (CLERK, ADM), (HRG, ADM), (HRC, ADM), (ADM, "")):
                db.add(models.NexusEmployee(id=f"emp-{em}", first_name=em.split(".")[1].split("@")[0].title(),
                                            last_name="Test", work_email=em, manager_email=mgr, company=CO,
                                            status="active", deleted_at=""))
            db.add(models.NexusRole(email=MGR, role="manager"))
            db.add(models.NexusRole(email=OTHER, role="manager"))
            db.add(models.NexusRole(email=ADM, role="administrator"))
            db.add(models.NexusGroup(id=GRANT, name="markout-ed", allowed_modules="hr:editor"))
            db.add(models.NexusGroupMember(group_id=GRANT, email=HRG))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def tearDown(self):
        self._cleanup()
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def _cleanup(self):
        db = database.SessionLocal()
        try:
            (db.query(models.NexusEmployee).execution_options(include_deleted=True)
               .filter(models.NexusEmployee.work_email.in_(ALL)).delete(synchronize_session=False))
            db.query(models.NexusRole).filter(models.NexusRole.email.in_(ALL)).delete(synchronize_session=False)
            db.query(models.HrEntity).filter(models.HrEntity.id == CO).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id == GRANT).delete(synchronize_session=False)
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id == GRANT).delete(synchronize_session=False)
            db.query(models.TimeOffRequest).filter(models.TimeOffRequest.employee_email.in_(ALL)).delete(synchronize_session=False)
            db.query(models.TimePunch).filter(models.TimePunch.employee_email.in_(ALL)).delete(synchronize_session=False)
            db.query(models.NexusNotification).filter(models.NexusNotification.recipient.in_(ALL)).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _mark(self, who, target=EMP, **extra):
        os.environ["NEXUS_DEV_EMAIL"] = who
        body = {"employee_email": target, "type": "sick", "start_date": DAY, "end_date": DAY,
                "note": "Called in at 7:40 AM", "confidential": True, "mark_out": True, **extra}
        return self.client.post("/timeclock/timeoff/on-behalf", json=body)

    def _row(self, req_id):
        db = database.SessionLocal()
        try:
            return db.query(models.TimeOffRequest).filter(models.TimeOffRequest.id == req_id).first()
        finally:
            db.close()

    def _bells(self, recipient):
        db = database.SessionLocal()
        try:
            return [(n.title, n.body) for n in db.query(models.NexusNotification)
                    .filter(models.NexusNotification.recipient == recipient).all()]
        finally:
            db.close()

    def test_a_manager_marks_their_report_out_and_it_is_final(self):
        r = self._mark(MGR)
        self.assertEqual(r.status_code, 200, r.text)
        row = self._row(r.json()["id"])
        self.assertEqual((row.status, row.approver, row.requested_by, row.approval_stage or ""),
                         ("approved", MGR, MGR, ""))
        self.assertTrue(any(t == "You Were Marked Out" for t, _ in self._bells(EMP)))

    def test_some_hours_are_kept(self):
        r = self._mark(MGR, start_time="12:00", end_time="17:00")
        self.assertEqual(r.status_code, 200, r.text)
        row = self._row(r.json()["id"])
        self.assertEqual((row.start_time, row.end_time), ("12:00", "17:00"))

    def test_hr_with_an_editor_grant_may_mark_someone_out(self):
        r = self._mark(HRG)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._row(r.json()["id"]).status, "approved")

    def test_nobody_else_may(self):
        # The level gate's own refusal ("Insufficient permissions") is its 401.
        self.assertIn(self._mark(CLERK).status_code, (401, 403))

    def test_a_manager_only_reaches_their_own_team(self):
        self.assertEqual(self._mark(OTHER).status_code, 403)

    def test_nobody_marks_themselves_out(self):
        r = self._mark(MGR, target=MGR)
        self.assertEqual(r.status_code, 403, r.text)

    def test_second_approval_by_hr_is_skipped_and_hr_gets_a_copy(self):
        with mock.patch.object(timeclock, "_second_hr_on", return_value=True):
            r = self._mark(MGR)
        self.assertEqual(r.status_code, 200, r.text)
        row = self._row(r.json()["id"])
        self.assertEqual((row.status, row.approval_stage or ""), ("approved", ""))
        self.assertTrue(self._bells(HRC), "HR hears about it")
        self.assertFalse(any("Awaiting HR" in t for t, _ in self._bells(HRC)))

    def test_it_never_pays(self):
        self._mark(MGR)
        db = database.SessionLocal()
        try:
            punches = db.query(models.TimePunch).filter(models.TimePunch.employee_email == EMP).count()
        finally:
            db.close()
        self.assertEqual(punches, 0)

    def test_a_private_reason_stays_off_everyone_elses_bells(self):
        self._mark(MGR)
        for who in (ADM, HRC):
            for title, body in self._bells(who):
                self.assertNotIn("7:40", f"{title} {body}")

    def test_without_mark_out_filing_on_behalf_is_unchanged(self):
        os.environ["NEXUS_DEV_EMAIL"] = MGR
        r = self.client.post("/timeclock/timeoff/on-behalf", json={
            "employee_email": EMP, "type": "sick", "start_date": DAY, "end_date": DAY})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._row(r.json()["id"]).status, "pending")


if __name__ == "__main__":
    unittest.main()
