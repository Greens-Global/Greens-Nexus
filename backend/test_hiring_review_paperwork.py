"""The second list of the 12/28/2026 hiring review: what a new hire is told,
and what HR changes while checking their packet.

    python -m pytest test_hiring_review_paperwork.py -q
"""
import re
import unittest
from datetime import datetime
from unittest import mock

import database
import hr_life_email as letter
import hr_life_events as hle
import hr_packet_chase as chase
import hr_packet_docs as hpd
import hr_paperwork
import models
from test_hr_offer import OfferCase, _setting
from test_hr_packet_review import CAND, HR, MGR

VALUES = {"first_name": "Jane", "last_name": "Doe", "dob": "1990-04-12", "gender": "Female", "phone": "555-0100",
          "address": "12 Pine St", "emergency_name": "John Doe", "emergency_relationship": "Brother",
          "emergency_phone": "555-0199", "answers": {"pan_number": "ABCDE1234F"}}


class PaperworkCase(OfferCase):
    def _hire(self):
        self.db.expire_all()
        return self.db.query(models.HrLifeEvent).filter_by(candidate_id="cand-1", kind="hire").one()

    def _emp(self):
        self.db.expire_all()
        return self.db.query(models.NexusEmployee).filter_by(id=self._hire().employee_id).one()

    def _intake(self, wait_for_hr=False):
        token = re.search(r"/intake/([A-Za-z0-9_\-]+)", self._wait_for_mail()[2]).group(1)
        with mock.patch.object(hpd, "release_after_intake", (lambda *a, **k: False) if wait_for_hr else hpd.release_after_intake):
            r = self.client.post(f"/hr/intake/public/{token}", json={"values": VALUES})
        self.assertEqual(r.status_code, 200, r.text)
        return token

    def _to_packet(self, wait_for_hr=False, **offer):
        self._send_and_sign(self._offer(**offer).json()["id"])
        return self._intake(wait_for_hr)


class NoticeTests(PaperworkCase):
    def test_once_they_signed_it_waits_on_the_company_not_on_them(self):
        self._to_packet()
        st = hr_paperwork.state(self.db, self._emp())
        self.assertEqual((st["status"], st["onThem"]), ("sent", True))
        db = database.SessionLocal()                 # signed (what the forms ask is test_federal_forms_packets')
        db.query(models.HrSignParty).filter_by(request_id=self._hire().sign_request_id, email=CAND).update({"status": "signed"})
        db.commit()
        db.close()
        st = hr_paperwork.state(self.db, self._emp())
        self.assertEqual((st["status"], st["onThem"]), ("awaiting_sender", False))
        self.assertIn("waiting for the company to sign", hr_paperwork.hr_line(st))
        # Ended with their signature on it: HR's to send again, still not "you".
        db = database.SessionLocal()
        db.query(models.HrLifeEvent).filter_by(id=self._hire().id).update({"status": "expired"})
        db.commit()
        db.close()
        st = hr_paperwork.state(self.db, self._emp())
        self.assertEqual((st["status"], st["onThem"]), ("expired", False))

    def test_someone_signing_on_paper_is_never_emailed_the_link(self):
        self._to_packet(wait_for_hr=True)
        ev = self._hire()
        self.assertEqual(self._verify(ev.id, in_person=True).status_code, 200)
        db = database.SessionLocal()
        db.query(models.HrSignRequest).update({"created_at": "2026-01-01T00:00:00"})
        db.commit()
        self.invited.clear()
        self.assertFalse(chase.remind_one(db, db.get(models.HrLifeEvent, ev.id), {"enabled": True, "text": False}))
        db.close()
        self.assertEqual(self.invited, [])

    def test_the_email_only_says_attached_when_it_is(self):
        kw = dict(stage="completed", role="subject", first_name="Jane", company="Greens Test", location="Irvine",
                  inputs={"job_title": "Analyst", "start_date": "2030-11-02", "employment_type": "full_time"}, pay={}, manager="Max",
                  note="", docs=[], link="https://nexus.test/sign/abc", sender={"name": "HR"}, party=models.HrSignParty(email=CAND, name="Jane"), req=models.HrSignRequest(title="x"))
        for kind in ("hire", "offer"):
            html = letter.compose(kind, **kw)[1]
            self.assertIn("attached", html)
            self.assertNotIn("/sign/abc", html)
            html = letter.compose(kind, attached=False, **kw)[1]
            self.assertNotIn("attached", html)
            self.assertIn("Open Your Signed Copy", html)
            self.assertIn("https://nexus.test/sign/abc", html)
        self.assertNotIn("signed by you and", letter.compose("offer", **kw)[1])     # the company never signs an offer


class ReviewTests(PaperworkCase):
    def _patch(self, **body):
        return self.client.patch(f"/hr/life-events/{self._hire().id}/values", json=body)

    def test_a_start_date_and_name_changed_on_the_packet_reach_people(self):
        self._to_packet(wait_for_hr=True)
        ev = self._hire()
        d = {k: v for k, v in (ev.intake or {}).items() if k != "answers"}
        r = self._patch(inputs={"start_date": "2030-12-02"}, details={**d, "last_name": "Doe-Smith", "answers": VALUES["answers"]})
        self.assertEqual(r.status_code, 200, r.text)
        emp, ev = self._emp(), self._hire()
        self.assertEqual((emp.start_date, emp.last_name), ("2030-12-02", "Doe-Smith"))
        self.assertEqual((ev.effective_date, ev.inputs["due_on"]), ("2030-12-02", "2030-12-02"))

    def test_it_can_move_earlier_than_the_offer_that_was_signed(self):
        self._to_packet(wait_for_hr=True)
        self.assertEqual(self._patch(inputs={"start_date": "2030-10-01"}).status_code, 200)      # the offer expired 10/28
        self.assertEqual(self._emp().start_date, "2030-10-01")
        soon = datetime.strptime(hle._today(), "%Y-%m-%d").strftime("%Y-%m-%d")
        self.assertGreater(hle._paperwork_due(soon), soon)                                        # never already due

    def test_a_us_companys_hire_in_india_gets_no_w4_or_i9(self):
        db = database.SessionLocal()
        us = db.get(models.HrPacketSetting, "s-hire")
        self.assertEqual(hpd.federal_kinds(us, "US", "employee"), ["w4", "i9"])
        self.assertEqual(hpd.federal_kinds(us, "US", "employee", "US"), ["w4", "i9"])
        self.assertEqual(hpd.federal_kinds(us, "US", "employee", "IN"), [])
        self.assertEqual(hpd.federal_kinds(us, "US", "contractor", "US"), [])
        _setting(db, "s-hire-in", "hire", "India Hiring", ["t-intake"], worker_type="employee", country="IN")
        db.commit()
        self.assertEqual(hpd.federal_kinds(db.get(models.HrPacketSetting, "s-hire-in"), "US", "employee"), [])
        db.close()


class AccessTests(PaperworkCase):
    def test_a_corrected_email_kills_the_old_details_link(self):
        token = self._to_packet(wait_for_hr=True)
        ev = self._hire()
        self.assertEqual(self._verify(ev.id).status_code, 200)
        self.assertEqual(self.client.get(f"/hr/intake/public/{token}").status_code, 200)
        db = database.SessionLocal()
        hle.reroute_hire_packet(db, db.get(models.HrCandidate, "cand-1"), "jane.new@gmail.com", HR)
        db.commit()
        db.close()
        self.assertNotEqual(self.client.get(f"/hr/intake/public/{token}").status_code, 200)

    def test_pay_typed_as_words_needs_the_pay_grant(self):
        ev = models.HrLifeEvent(id="x", kind="promotion", status="sent", inputs={"salary_text": "$95,000", "job_title": "Analyst"})
        self.assertNotIn("salary_text", hle.ser_event(self.db, ev, show_pay=False)["inputs"])
        self.assertIn("salary_text", hle.ser_event(self.db, ev, show_pay=True)["inputs"])

    def test_the_signed_offer_withdraws_an_interview_still_booked(self):
        from routers import hr_interviews as hi
        offer = self._offer().json()["id"]
        db = database.SessionLocal()
        db.add(models.HrInterview(id="iv-1", candidate_id="cand-1", status="scheduled", at="2030-10-01T17:00:00Z",
                                  organizer_email=MGR, event_id="ev-1", interviewer_emails=[MGR]))
        db.commit()
        db.close()
        gone = []
        with mock.patch.object(hi, "_graph_cancel_meeting", lambda org, ev: gone.append(ev) or ""):
            self._send_and_sign(offer)
        self.db.expire_all()
        self.assertEqual((gone, self.db.get(models.HrInterview, "iv-1").status), (["ev-1"], "canceled"))


del OfferCase, PaperworkCase

if __name__ == "__main__":
    unittest.main()
