"""The hiring packet keeps asking, and one rule says whose paperwork is not
done (Neil, 12/18/2026): a daily email and a gentle text while the packet
waits on the new hire - never the day it went out, never twice a day, never
once it is no longer their move - and `hr_paperwork.state` for the Time
Clock notice, HR's Time Sheet line and the People list.

    python -m pytest test_hr_packet_chase.py
"""
import re
from unittest import mock
from datetime import datetime, timedelta, timezone

import database
import hr_packet_chase as chase
import hr_packet_docs as hpd
import hr_paperwork
import hr_reminder_config
import models
import sentdm
from test_hr_offer import OfferCase
from test_hr_packet_review import CAND, CO, HR

YESTERDAY = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
CFG = {"enabled": True, "text": True}


class ChaseCase(OfferCase):
    def setUp(self):
        super().setUp()
        # Signing the W-4 and I-9 is test_federal_forms_packets.py's.
        forms = mock.patch.object(hpd, "FEDERAL_ALWAYS", ())
        forms.start()
        self.addCleanup(forms.stop)
        self.texts = []
        self._send_text, self._configured = sentdm.send_text, sentdm.configured
        sentdm.send_text = lambda phone, text: (self.texts.append((phone, text)), (True, "ok"))[1]
        sentdm.configured = lambda: True

    def tearDown(self):
        sentdm.send_text, sentdm.configured = self._send_text, self._configured
        super().tearDown()

    def _packet_out(self):
        db = database.SessionLocal()
        db.query(models.HrCandidate).filter_by(id="cand-1").update({"phone": "+1 (555) 010-0123"})
        db.commit()
        db.close()
        offer = self._offer().json()
        self._send_and_sign(offer["id"])
        self._wait_for_mail()
        self.db.expire_all()
        return self.db.query(models.HrLifeEvent).filter_by(candidate_id="cand-1", kind="hire").one()

    def _remind(self, ev, cfg=CFG):
        db = database.SessionLocal()
        try:
            return chase.remind_one(db, db.query(models.HrLifeEvent).filter_by(id=ev.id).first(), cfg)
        finally:
            db.close()

    def _age(self, ev, **cols):
        db = database.SessionLocal()
        row = db.query(models.HrLifeEvent).filter_by(id=ev.id).first()
        for k, v in cols.items():
            setattr(row, k, v)
        row.inputs = {k: v for k, v in (row.inputs or {}).items() if k != "reminded_on"}
        db.commit()
        db.close()


class DetailsReminderTests(ChaseCase):
    def test_not_the_day_it_went_out_then_once_a_day_with_a_fresh_link_and_a_text(self):
        ev = self._packet_out()
        first_hash, mails = ev.intake_token_hash, len(self.mails)
        self.assertFalse(self._remind(ev))                       # it went out today
        self.assertEqual((len(self.mails), self.texts), (mails, []))

        self._age(ev, intake_sent_at=YESTERDAY)
        self.assertTrue(self._remind(ev))
        to, subject, html, *_who = self.mails[-1]
        self.assertEqual(to, CAND)
        self.assertTrue(subject.startswith("Reminder: "), subject)
        self.assertIn("This link replaces the one in our earlier email.", html)
        token = re.search(r"/intake/([A-Za-z0-9_\-]+)", html).group(1)
        self.db.expire_all()
        now = self.db.query(models.HrLifeEvent).filter_by(id=ev.id).one()
        self.assertNotEqual(now.intake_token_hash, first_hash)   # only the newest link works
        self.assertEqual(self.client.get(f"/hr/intake/public/{token}").status_code, 200)
        self.assertEqual(now.intake_sent_at, YESTERDAY)          # "sent on" is still when it first went
        # ... and one gentle text, naming nothing private.
        self.assertEqual(len(self.texts), 1)
        self.assertIn("Your onboarding paperwork is still waiting for you", self.texts[0][1])
        self.assertNotIn("http", self.texts[0][1])

        self.assertFalse(self._remind(ev))                       # they heard today already
        self.assertEqual(len(self.texts), 1)

    def test_no_text_when_texts_are_off_and_nothing_once_it_is_not_their_move(self):
        ev = self._packet_out()
        self._age(ev, intake_sent_at=YESTERDAY)
        self.assertTrue(self._remind(ev, {"enabled": True, "text": False}))
        self.assertEqual(self.texts, [])                         # the email went, the text did not

        for change in ({"status": "voided"}, {"status": "review"}, {"status": "completed"},
                       {"status": "intake", "intake_expires_on": "2020-01-01"}):
            self._age(ev, intake_sent_at=YESTERDAY, **change)
            self.assertFalse(self._remind(ev), change)
        # A rejected candidate is never chased.
        self._age(ev, status="intake", intake_expires_on="2099-01-01", intake_sent_at=YESTERDAY)
        db = database.SessionLocal()
        db.query(models.HrCandidate).filter_by(id="cand-1").update({"stage": "rejected"})
        db.commit()
        db.close()
        self.assertFalse(self._remind(ev))

    def test_the_setting_turns_it_off_and_takes_only_what_it_knows(self):
        self.assertEqual(hr_reminder_config.defaults()["hiringPacket"], {"enabled": True, "text": True})
        out = hr_reminder_config.validate({"hiringPacket": {"enabled": False, "text": False}})
        self.assertEqual(out["hiringPacket"], {"enabled": False, "text": False})
        with self.assertRaises(hr_reminder_config.ReminderConfigError):
            hr_reminder_config.validate({"hiringPacket": {"text": "yes"}})


class SigningReminderTests(ChaseCase):
    def test_the_packet_waiting_on_their_signature_is_sent_again_and_then_stops_when_signed(self):
        ev = self._packet_out()
        html = self.mails[-1][2]
        token = re.search(r"/intake/([A-Za-z0-9_\-]+)", html).group(1)
        r = self.client.post(f"/hr/intake/public/{token}", json={"values": {
            "first_name": "Jane", "last_name": "Doe", "dob": "1990-04-12", "gender": "Female", "phone": "+1 (555) 010-0123", "address": "12 Pine St", "emergency_name": "John Doe",
            "emergency_relationship": "Brother", "emergency_phone": "555-0199",
            "answers": {"pan_number": "ABCDE1234F"}}})
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        ev = self.db.query(models.HrLifeEvent).filter_by(id=ev.id).one()
        self.assertEqual(ev.status, "sent")
        self.assertFalse(self._remind(ev))                       # it opened for signing today

        # A day later: Nexus Sign's own invitation again, logged as automatic, and one text.
        db = database.SessionLocal()
        db.query(models.HrSignEvent).filter_by(request_id=ev.sign_request_id).update({"at": YESTERDAY})
        db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).update({"created_at": YESTERDAY})
        db.commit()
        db.close()
        self.assertTrue(self._remind(ev))
        self.db.expire_all()
        logged = [e.detail for e in self.db.query(models.HrSignEvent).filter_by(request_id=ev.sign_request_id, type="reminded")]
        self.assertEqual(logged, ["automatic hiring paperwork reminder"])
        self.assertEqual(len(self.texts), 1)
        self.assertFalse(self._remind(ev))

        # Signed by them: it waits on the company now - they are left alone.
        self._sign(self._party(ev.sign_request_id, CAND))
        db = database.SessionLocal()
        db.query(models.HrSignEvent).filter_by(request_id=ev.sign_request_id).update({"at": YESTERDAY})
        db.commit()
        db.close()
        self.assertFalse(self._remind(self._ev(ev.id)))


class PaperworkRuleTests(ChaseCase):
    def _emp(self):
        self.db.expire_all()
        cand = self.db.query(models.HrCandidate).filter_by(id="cand-1").one()
        return self.db.query(models.NexusEmployee).filter_by(id=cand.employee_id).one()

    def test_not_done_until_the_packet_is_signed_and_says_whose_move_it_is(self):
        ev = self._packet_out()
        st = hr_paperwork.state(self.db, self._emp())
        self.assertEqual((st["status"], st["onThem"], st["eventId"]), ("intake", True, ev.id))
        self.assertEqual(hr_paperwork.hr_line(st), "Hiring paperwork not done - waiting for their details")
        self._age(ev, status="review")
        self.assertEqual(hr_paperwork.state(self.db, self._emp())["onThem"], False)
        self._age(ev, status="voided")
        self.assertEqual(hr_paperwork.state(self.db, self._emp())["status"], "voided")
        self._age(ev, status="completed")
        self.assertIsNone(hr_paperwork.state(self.db, self._emp()))
        self.assertEqual(hr_paperwork.hr_line(None), "")

    def test_someone_with_an_account_and_no_documents_is_missing_only_if_they_started_since(self):
        def add(eid, **kw):
            self.db.add(models.NexusEmployee(**{"id": eid, "work_email": f"{eid}@x.com", "first_name": eid, "last_name": "Test",
                                                "status": "active", "start_date": "2026-12-14", **kw}))
        add("new")                                               # the Anushka case
        add("old", start_date="2024-03-01")                      # hired on paper, before Nexus sent packets
        add("filed", compliance={"paperworkOnFile": {"by": "hr@x.com", "at": "2026-12-15"}})
        add("guest", identity_type="guest")
        add("gone", status="offboarded")
        self.db.commit()
        people = self.db.query(models.NexusEmployee).filter(models.NexusEmployee.id.in_(["new", "old", "filed", "guest", "gone"])).all()
        states = hr_paperwork.state_map(self.db, people)
        self.assertEqual({k: v["status"] for k, v in states.items()}, {"new": "missing"})
        self.assertFalse(states["new"]["onThem"])                # HR's to send - never told to the person
        self.assertEqual(hr_paperwork.hr_line(states["new"]), "Paperwork missing - no offer or hiring packet on file")
        for eid in ("new", "old", "filed", "guest", "gone"):
            self.db.query(models.NexusEmployee).filter_by(id=eid).delete()
        self.db.commit()

    def test_hr_reads_it_on_the_time_sheet_and_the_people_list_and_the_person_on_their_time_clock(self):
        ev = self._packet_out()
        emp = self._emp()
        db = database.SessionLocal()
        db.query(models.NexusEmployee).filter_by(id=emp.id).update({"work_email": "jane.doe@x.com"})
        db.commit()
        db.close()
        # HR: the line for one person, and the same words on their row of the People list.
        self.assertEqual(self.client.get("/hr/paperwork", params={"email": "Jane.Doe@x.com"}).json(),
                         {"line": "Hiring paperwork not done - waiting for their details"})
        row = next(r for r in self.client.get("/hr/employees").json() if r["id"] == emp.id)
        self.assertEqual(row["paperwork"], "Hiring paperwork not done - waiting for their details")
        self.assertEqual(self.client.get("/hr/paperwork", params={"email": "nobody@x.com"}).json(), {"line": ""})
        # Signed: nothing left to say, anywhere.
        self._age(ev, status="completed")
        self.assertEqual(self.client.get("/hr/paperwork", params={"email": "jane.doe@x.com"}).json(), {"line": ""})
        row = next(r for r in self.client.get("/hr/employees").json() if r["id"] == emp.id)
        self.assertEqual(row["paperwork"], "")

    def test_hr_marks_paperwork_as_on_file_for_someone_hired_on_paper(self):
        self.db.add(models.NexusEmployee(id="paper", work_email="paper@x.com", first_name="Pat", last_name="Paper",
                                         status="active", start_date="2026-12-14", company=CO))
        self.db.commit()
        self.assertEqual(self.client.get("/hr/paperwork", params={"email": "paper@x.com"}).json()["line"],
                         "Paperwork missing - no offer or hiring packet on file")
        r = self.client.post("/hr/employees/paper/paperwork-on-file", json={"on_file": True})
        self.assertEqual((r.status_code, r.json()), (200, {"line": "", "onFile": True}))
        self.db.expire_all()
        kept = self.db.query(models.NexusEmployee).filter_by(id="paper").one().compliance["paperworkOnFile"]
        self.assertEqual(kept["by"], HR)                          # who said so, and when, is kept
        r = self.client.post("/hr/employees/paper/paperwork-on-file", json={"on_file": False})
        self.assertEqual(r.json()["line"], "Paperwork missing - no offer or hiring packet on file")
        self.db.query(models.NexusEmployee).filter_by(id="paper").delete()
        self.db.commit()

    def test_the_person_is_told_on_their_time_clock_but_never_for_paperwork_nobody_sent(self):
        ev = self._packet_out()
        db = database.SessionLocal()
        db.query(models.NexusEmployee).filter_by(id=self._emp().id).update({"work_email": "jane.doe@x.com"})
        db.add(models.NexusEmployee(id="nosent", work_email="nosent@x.com", first_name="No", last_name="Sent",
                                    status="active", start_date="2026-12-14", company=CO))
        db.commit()
        db.close()
        try:
            self._as("jane.doe@x.com")
            mine = self.client.get("/myhr/paperwork").json()
            self.assertEqual((mine["pending"], mine["status"], mine["onMe"]), (True, "intake", True))
            self._age(ev, status="completed")
            self.assertEqual(self.client.get("/myhr/paperwork").json(), {"pending": False})
            # Missing altogether is HR's to fix: the person is not told they cannot be paid.
            self._as("nosent@x.com")
            self.assertEqual(self.client.get("/myhr/paperwork").json(), {"pending": False})
        finally:
            self._as(HR)
            self.db.query(models.NexusEmployee).filter_by(id="nosent").delete()
            self.db.commit()


class CompanySignerTests(ChaseCase):
    """Once the new hire has signed, whoever signs for the company hears about
    it three ways - the email, a bell, and the Daily Briefing every morning -
    until they sign; then none of them (Pranshu, 12/18/2026: "once it is
    signed then there should be no notification")."""

    def _bells(self, request_id):
        self.db.expire_all()
        return [n for n in self.db.query(models.NexusNotification).filter_by(recipient=HR, ref_id=request_id)
                if n.title.startswith("Signature Required:")]

    def test_email_bell_and_briefing_from_the_moment_the_hire_signs_until_the_company_signs(self):
        import daily_briefing
        from routers import esign
        emailed, real = [], esign._send_sign_email
        esign._send_sign_email = lambda party, req, sender, custom=None: (emailed.append(party.email), (True, ""))[1]
        try:
            ev = self._packet_out()
            token = re.search(r"/intake/([A-Za-z0-9_\-]+)", self.mails[-1][2]).group(1)
            r = self.client.post(f"/hr/intake/public/{token}", json={"values": {
                "first_name": "Jane", "last_name": "Doe", "dob": "1990-04-12", "gender": "Female", "phone": "+1 (555) 010-0123", "address": "12 Pine St", "emergency_name": "John Doe",
            "emergency_relationship": "Brother", "emergency_phone": "555-0199",
                "answers": {"pan_number": "ABCDE1234F"}}})
            self.assertEqual(r.status_code, 200, r.text)
            ev = self._ev(ev.id)
            rid = ev.sign_request_id
            # The hire has not signed yet: nothing asks the company for anything.
            self.assertEqual((self._bells(rid), daily_briefing._esign_action_rows(self.db, HR)), ([], []))
            self.assertNotIn(HR, emailed)

            self._sign(self._party(rid, CAND))
            # Their turn: the email, one bell that opens the document, and a line in the briefing.
            self.assertIn(HR, emailed)
            bells = self._bells(rid)
            self.assertEqual(len(bells), 1)
            self.assertEqual((bells[0].actioned, bells[0].closed_by or ""), (False, ""))
            self.assertIn("sign:", bells[0].action)
            rows = daily_briefing._esign_action_rows(self.db, HR)
            self.assertEqual([(x["title"], x["detail"]) for x in rows], [("Sign: Hiring Packet - Jane Doe", "Signature required")])
            # Tomorrow's briefing still has it - it reads whose turn it is, not what was sent.
            self.assertEqual(len(daily_briefing._esign_action_rows(self.db, HR)), 1)
            # The hire is not chased while it waits on the company.
            self.assertFalse(self._remind(self._ev(ev.id)))

            self._sign(self._party(rid, HR))
            # Signed: the bell is done and out of their list, and the briefing has nothing.
            bells = self._bells(rid)
            self.assertEqual([(b.actioned, b.closed_by) for b in bells], [(True, HR)])
            self.assertEqual(daily_briefing._esign_action_rows(self.db, HR), [])
            self.assertEqual(self._ev(ev.id).status, "completed")
            self.assertEqual(emailed.count(HR), 1)                  # asked once by email; never again after signing
        finally:
            esign._send_sign_email = real

    def test_a_voided_packet_takes_the_company_signers_bell_with_it(self):
        ev = self._packet_out()
        token = re.search(r"/intake/([A-Za-z0-9_\-]+)", self.mails[-1][2]).group(1)
        self.client.post(f"/hr/intake/public/{token}", json={"values": {
            "first_name": "Jane", "last_name": "Doe", "dob": "1990-04-12", "gender": "Female", "phone": "+1 (555) 010-0123", "address": "12 Pine St", "emergency_name": "John Doe",
            "emergency_relationship": "Brother", "emergency_phone": "555-0199",
            "answers": {"pan_number": "ABCDE1234F"}}})
        rid = self._ev(ev.id).sign_request_id
        self._sign(self._party(rid, CAND))
        self.assertEqual(len(self._bells(rid)), 1)
        r = self.client.post(f"/esign/requests/{rid}/void")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([(b.actioned, b.closed_by) for b in self._bells(rid)], [(True, HR)])

