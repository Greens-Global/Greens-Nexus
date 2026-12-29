"""A candidate who is already in People (Neil, 12/28/2026): the card says so
and HR closes it as Hired onto the record that exists - never a second person.

    python -m pytest test_hiring_in_people.py -q
"""
import unittest

# First: it binds the database to its own throwaway file before anything opens it.
from test_hiring_pipeline import ENT, HR_USER, NEIL, PipelineCase  # isort: skip

from fastapi import HTTPException  # noqa: E402

import models  # noqa: E402
from routers import hr  # noqa: E402
from routers import hr_interviews as hi  # noqa: E402

VIEWER = {"email": "vic.viewer@greensglobal.com", "level": 1, "role": "employee"}


class InPeopleTests(PipelineCase):
    def _person(self, **kw):
        row = dict(id="e-jane", employee_code="GG-050", first_name="Jane", last_name="Doe", company=ENT, status="active",
                   personal_email="Jane@Gmail.com", work_email="jane.doe@greensglobal.com", start_date="2026-12-14")
        self.db.add(models.NexusEmployee(**{**row, **kw}))
        self.db.commit()

    def _row(self, cid):
        return next(c for c in hr.list_candidates(user=HR_USER, db=self.db) if c["id"] == cid)

    def _hired_as(self, cid, eid="e-jane", user=HR_USER):
        return hr.candidate_hired_as(cid, hr.HiredAsIn(employee_id=eid), user=user, db=self.db)

    def test_the_board_names_the_person_with_the_same_email(self):
        cid = self._cand("decision")
        self.assertIsNone(self._row(cid)["inPeople"])
        self._person()
        self.assertEqual(self._row(cid)["inPeople"],
                         {"id": "e-jane", "name": "Jane Doe", "employeeCode": "GG-050", "startDate": "2026-12-14"})

    def test_someone_who_left_or_a_closed_card_is_not_offered(self):
        self._person(status="offboarded")
        self.assertIsNone(self._row(self._cand("decision"))["inPeople"])
        self.db.query(models.NexusEmployee).filter_by(id="e-jane").update({"status": "active"})
        self.db.commit()
        self.assertIsNone(self._row(self._cand("rejected"))["inPeople"])

    def test_marking_them_hired_closes_the_card_onto_that_record(self):
        self.db.add(models.HrDepartment(id="d-acct", company_id=ENT, name="Accounting", lead_email=NEIL))
        self.db.commit()
        cid = self._add(role_id="role-analyst")["id"]                          # with a "Screen Jane Doe" task open
        self._schedule(cid)
        self._person()
        self.invites.clear()
        before = self.db.query(models.NexusEmployee).count()
        out = self._hired_as(cid)
        self.assertEqual((out["stage"], out["employeeId"], out["inPeople"]), ("hired", "e-jane", None))
        self.assertEqual(self.db.query(models.NexusEmployee).count(), before)
        self.assertEqual(self.invites, [("cancel", "ev1")])                    # the round still booked is withdrawn
        cand = self._stage(cid)
        self.assertEqual(cand.interview_at, "")
        self.assertTrue(self.db.query(models.Task).filter_by(id=cand.screen_task_id).first().completed)
        move = self.db.query(models.HrStageEvent).filter_by(candidate_id=cid, from_stage="interview", to_stage="hired").one()
        self.assertEqual(move.note, "Already in People (GG-050, start date 12/14/2026) - marked hired")

    def test_it_takes_their_seat_on_the_opening(self):
        self.db.query(models.HrJobOpening).delete()
        self.db.add(models.HrJobOpening(id="op-1", company=ENT, title="Analyst", status="open", seats=1))
        self.db.commit()
        cid = self._add(opening_id="op-1")["id"]
        self._person()
        self._hired_as(cid)
        self.assertEqual(self.db.query(models.HrJobOpening).filter_by(id="op-1").first().status, "filled")

    def test_only_the_person_with_that_email_and_only_hr(self):
        cid = self._cand("decision")
        self._person()
        self._person(id="e-sam", personal_email="sam@gmail.com", work_email="sam@greensglobal.com")
        for kw, code in ((dict(eid="e-sam"), 409), (dict(user=VIEWER), 403)):
            with self.assertRaises(HTTPException) as e:
                self._hired_as(cid, **kw)
            self.assertIn(e.exception.status_code, (code, 404))
        self.assertEqual(self._stage(cid).stage, "decision")
        self._hired_as(cid)
        with self.assertRaises(HTTPException) as e:
            self._hired_as(cid)
        self.assertEqual(e.exception.detail, "They are already Hired.")

    def test_an_offer_still_out_is_voided_first(self):
        cid = self._cand("offer")
        self._person()
        self.db.query(models.HrLifeEvent).delete()
        self.db.add(models.HrLifeEvent(id="ev-out", kind="offer", status="sent", candidate_id=cid, entity_id=ENT))
        self.db.commit()
        with self.assertRaises(HTTPException) as e:
            self._hired_as(cid)
        self.assertEqual(e.exception.status_code, 409)
        self.assertIn("void it first", e.exception.detail)

    def test_adding_someone_in_people_names_the_candidate_they_were(self):
        cid = self._cand("decision", role_id="role-analyst")

        def add(**kw):
            body = {"first_name": "Jane", "last_name": "Doe", "company": ENT, "personal_email": "jane@gmail.com"}
            return hr.create_employee(hr.EmployeeIn(**{**body, **kw}), user=HR_USER, db=self.db)
        self.assertNotIn("openCandidate", add(personal_email="someone.else@gmail.com"))
        out = add()
        self.assertEqual(out["openCandidate"], {"id": cid, "name": "Jane Doe", "roleTitle": "Senior Analyst",
                                                "stage": "decision", "stageLabel": "Decision"})
        self.assertEqual(self._stage(cid).stage, "decision")                   # an offer only: nothing moved


class RecordingNoticeTests(PipelineCase):
    def test_a_teams_invite_says_the_call_is_recorded_and_an_in_person_one_does_not(self):
        cid = self._add()["id"]
        self._schedule(cid)
        self.assertIn(hi.RECORDING_NOTICE, self.invites[-1][0][2])
        self._schedule(cid, mode="in_person", location="1 Main St, Irvine, CA")
        self.assertNotIn("record", self.invites[-1][0][2].lower())


del PipelineCase

if __name__ == "__main__":
    unittest.main()
