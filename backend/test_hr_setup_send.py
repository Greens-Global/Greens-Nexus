"""Sending the setup emails (hr_setup_send.py): the password and the username
never share an email, the password is never kept, nothing goes twice, and the
First Day email waits for the day, the hour and a manager.

    python -m pytest test_hr_setup_send.py
"""
import json
import os
import types
import unittest
from datetime import datetime, timezone
from unittest import mock

import _testdb  # noqa: F401

import hr_life_email
import hr_reminder_config
import hr_setup_email
import hr_setup_send as send
from database import Base, SessionLocal, engine
from models import (HrEntity, HrLifeEvent, HrProvisionRun, HrSetupEmail, KbCourse, KbTrainingPlan, NexusEmployee, NexusNotification,
                    NexusSetting)

HR, ME, PW = "carla@greensglobal.com", "neil@greensglobal.com", "Gn-SECRETpw12"
SEVEN_AM = datetime(2027, 1, 4, 15, 0, tzinfo=timezone.utc)        # Monday 7:00 AM in California


class SendCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        Base.metadata.create_all(engine)

    def setUp(self):
        self.db = SessionLocal()
        for t in (HrSetupEmail, HrProvisionRun, NexusNotification, KbTrainingPlan, KbCourse, HrLifeEvent, NexusEmployee, HrEntity, NexusSetting):
            self.db.query(t).delete()
        self.db.add_all([
            HrEntity(id="ov", name="Oversite Management, Inc", legal_name="Oversite Management, Inc.", country="US", region="CA", hr_contact_email=HR),
            NexusEmployee(id="me", first_name="Neil", last_name="K", work_email=ME, status="active"),
            NexusEmployee(id="h", first_name="Carla", last_name="Ruiz", work_email=HR, status="active"),
            NexusEmployee(id="g", first_name="Luis", last_name="Ortega", work_email="luis@greensstorage.com", status="active"),
            NexusEmployee(id="n", first_name="Maya", last_name="Torres", status="active", start_date="2027-01-04", employment_type="full_time", country="US",
                          state="CA", manager_email="luis@greensstorage.com", company="ov", department="Operations", job_title="Site Manager I",
                          work_email="maya@greensstorage.com", personal_email="maya@example.com", m365_id="m365-1"),
            NexusSetting(key=send.SINCE, value="2026-12-24", updated_by=ME, updated_at="")])
        self.db.commit()
        import cache
        cache.settings_config.invalidate("hr_reminder_config")
        self.mails, self.posts, self.ok = [], [], True
        from routers import esign
        import graph_mail
        import httpx
        for p in (mock.patch.dict(os.environ, {"NEXUS_FROM_EMAIL": "nexus@greensglobal.com"}),
                  mock.patch.object(esign, "_graph_send_mail", lambda **kw: (self.mails.append(kw), (self.ok, "" if self.ok else "down"))[1]),
                  mock.patch.object(graph_mail, "_graph_token", lambda: "t"),
                  mock.patch.object(httpx, "post", lambda url, **kw: (self.posts.append(kw["json"]),
                                                                       types.SimpleNamespace(is_success=self.ok, status_code=202 if self.ok else 500))[1])):
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        self.db.close()

    def person(self):
        self.db.expire_all()
        return self.db.get(NexusEmployee, "n")

    def rows(self):
        self.db.expire_all()
        return {r.kind: r.status for r in self.db.query(HrSetupEmail).all()}


class AccountTests(SendCase):
    def test_the_password_goes_alone_and_is_never_kept(self):
        ok, detail = send.send_password(self.db, self.person(), PW, HR)
        self.assertTrue(ok)
        body = self.posts[0]
        self.assertIs(body["saveToSentItems"], False)
        html = body["message"]["body"]["content"]
        self.assertIn(PW, html)
        self.assertNotIn("maya@greensstorage.com", html)
        self.assertEqual(body["message"]["toRecipients"][0]["emailAddress"]["address"], "maya@example.com")
        self.assertEqual(body["message"]["replyTo"][0]["emailAddress"]["address"], "hr@oversitemanagement.com")
        send.send_account(self.db, self.person(), HR)
        mail = self.mails[0]
        self.assertNotIn(PW, mail["html"])
        self.assertIn("maya@greensstorage.com", mail["html"])
        self.assertEqual((mail["display_name"], mail["reply_to"]), ("Human Resources, Oversite Management", "hr@oversitemanagement.com"))
        self.assertEqual(self.rows(), {"password": "sent", "account": "sent"})
        kept = json.dumps([[str(getattr(r, c.name)) for c in HrSetupEmail.__table__.columns] for r in self.db.query(HrSetupEmail).all()])
        self.assertNotIn("SECRET", kept + detail)

    def test_an_account_it_made_by_hand_never_claims_the_password_went(self):
        send.send_account(self.db, self.person(), HR)
        self.assertNotIn("We emailed it", self.mails[0]["html"])
        self.assertIn("It comes to your personal email", self.mails[0]["html"])

    def test_no_manager_or_no_personal_email_is_said_not_sent(self):
        e = self.person()
        e.manager_email = ""
        self.db.commit()
        self.assertEqual(send.send_account(self.db, self.person(), HR), (False, send.NO_MANAGER))
        e.personal_email = ""
        self.db.commit()
        self.assertFalse(send.send_password(self.db, self.person(), PW, HR)[0])
        self.assertEqual((self.mails, self.posts), ([], []))


class FirstDayTests(SendCase):
    def test_from_six_am_their_time_once(self):
        self.assertEqual(send.run_first_day(datetime(2027, 1, 4, 13, 30, tzinfo=timezone.utc)), 0)      # 5:30 AM
        self.assertEqual(send.run_first_day(SEVEN_AM), 1)
        self.assertEqual(send.run_first_day(SEVEN_AM), 0)
        self.assertEqual((len(self.mails), self.mails[0]["to_email"]), (1, "maya@greensstorage.com"))
        self.assertIn("Welcome aboard, Maya!", self.mails[0]["html"])

    def test_nobody_who_started_before_the_release_or_has_no_account(self):
        for change in ({"start_date": "2026-12-23"}, {"m365_id": ""}, {"status": "offboarded"}, {"start_date": "2027-01-05"}):
            e = self.person()
            old = {k: getattr(e, k) for k in change}
            for k, v in change.items():
                setattr(e, k, v)
            self.db.commit()
            self.assertEqual(send.run_first_day(datetime(2027, 1, 4, 15, 0, tzinfo=timezone.utc)), 0, change)
            e = self.person()
            for k, v in old.items():
                setattr(e, k, v)
            self.db.commit()

    def test_a_new_mailbox_gets_half_an_hour(self):
        self.db.add(HrProvisionRun(id="r", employee_id="n", status="done", started_at="2027-01-04T14:50:00+00:00"))
        self.db.commit()
        self.assertEqual(send.run_first_day(SEVEN_AM), 0)
        self.assertEqual(send.run_first_day(datetime(2027, 1, 4, 15, 30, tzinfo=timezone.utc)), 1)

    def test_no_manager_waits_tells_hr_once_and_goes_when_there_is_one(self):
        e = self.person()
        e.manager_email = ""
        self.db.commit()
        send.run_first_day(SEVEN_AM)
        send.run_first_day(SEVEN_AM)
        self.assertEqual((self.rows(), self.mails), ({"first_day": "held"}, []))
        self.assertEqual([n.recipient for n in self.db.query(NexusNotification).all()], [HR])
        e = self.person()
        e.manager_email = "luis@greensstorage.com"
        self.db.commit()
        self.assertEqual(send.run_first_day(SEVEN_AM), 1)

    def test_a_failed_send_is_tried_three_times(self):
        self.ok = False
        for _ in range(5):
            send.run_first_day(SEVEN_AM)
        self.assertEqual((len(self.mails), self.rows()), (3, {"first_day": "failed"}))

    def test_the_settings_switch_stops_it(self):
        hr_reminder_config.save_config(self.db, {"firstDayEmail": {"enabled": False}}, {"email": ME})
        self.assertEqual(send.run_first_day(SEVEN_AM), 0)


class SeedTests(SendCase):
    def test_once_and_never_on_an_empty_database(self):
        self.assertIsNone(send.apply_once(self.db))                    # already released
        self.db.query(NexusSetting).delete()
        self.db.commit()
        self.assertEqual(len(send.apply_once(self.db)["paths"]), 5)
        self.assertIsNone(send.apply_once(self.db))
        self.db.query(NexusSetting).delete()
        self.db.query(NexusEmployee).delete()
        self.db.commit()
        self.assertIsNone(send.apply_once(self.db))


class DetailsEmailTests(SendCase):
    def test_the_details_email_looks_like_the_rest(self):
        for after, step in ((True, 2), (False, 1)):
            ev = HrLifeEvent(id="e", kind="hire", entity_id="ov", subject_name="Maya Torres", subject_email="maya@example.com",
                             inputs={"job_title": "Site Manager I", "after_offer": after}, intake_expires_on="2027-01-04")
            subject, html = hr_life_email.intake_email(self.db, ev, "https://x/link")
            self.assertIn("please confirm your details", subject)
            for text in (f"Onboarding Step {step} of 4", "Human Resources", "https://x/link", "January 4, 2027", "</body>"):
                self.assertIn(text, html)
            self.assertEqual(hr_life_email.intake_from(self.db, ev), {"name": "Human Resources, Oversite Management", "reply_to": "hr@oversitemanagement.com"})

    def test_before_the_packet_is_signed_a_ggcon_hire_reads_ggcon(self):
        self.db.add(HrEntity(id="in", name="GGCon Pvt. Ltd (India)", legal_name="GGCon Pvt. Ltd (India)", country="IN"))
        self.db.commit()
        for after in (True, False):
            ev = HrLifeEvent(id="e", kind="hire", entity_id="in", subject_name="Rohan Iyer", subject_email="r@example.com",
                             inputs={"job_title": "IT Associate", "after_offer": after})
            subject, html = hr_life_email.intake_email(self.db, ev, "https://x/link")
            self.assertIn("GGCon", subject)
            self.assertNotIn("Greens Global", html)
            self.assertEqual(hr_life_email.intake_from(self.db, ev), {"name": "Human Resources, GGCon Pvt. Ltd (India)", "reply_to": "hr@greensglobal.com"})

    def test_no_side_bar_in_a_raise_letter(self):
        html = hr_life_email._pay_card({"new": "$30.00 per hour", "previous": "$28.00 per hour", "delta": 2, "currency": "USD", "unit": "per hour"}, "#15803d", "#ecfdf5")
        self.assertNotIn("0 0 12px", html)
        self.assertIn("$30.00 per hour", html)

    def test_the_password_email_never_names_the_account(self):
        c = hr_setup_email.context_for(self.db, self.person())
        _s, html = hr_setup_email.temporary_password(c, "<b>&x")
        self.assertIn("&lt;b&gt;&amp;x", html)
        self.assertNotIn(c["work_email"], html)


if __name__ == "__main__":
    unittest.main()
