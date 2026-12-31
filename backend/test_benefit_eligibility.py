"""Benefit eligibility (Neil, 12/30/2026) - benefit_eligibility.py: the dates
against the handbook and the 401(k) plan, who is asked about, and HR's task,
bell and email - once ahead, once on the day, never for someone who left.

    python -m pytest test_benefit_eligibility.py
"""
import os
import tempfile
import unittest
from datetime import date, timedelta

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import benefit_eligibility as be  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import graph_mail  # noqa: E402
import hr_probation  # noqa: E402
import hr_reminder_config as hrc  # noqa: E402
import main  # noqa: E402,F401
import models  # noqa: E402
from routers import esign  # noqa: E402

D = "@greensglobal.com"
HR = "hana.hr" + D
CO, IN = "co-ben", "co-ind"


class Dates(unittest.TestCase):
    def test_health_is_the_first_of_the_month_after_day_60(self):
        for start, want in (("2027-01-15", "2027-04-01"),     # the handbook example: day 60 is 03/15
                            ("2026-10-05", "2027-01-01"), ("2026-12-14", "2027-03-01"),
                            ("2026-11-02", "2027-01-01"),     # day 60 is 12/31
                            ("2026-11-03", "2027-02-01")):    # day 60 is 01/01: the NEXT first
            self.assertEqual(be.health_on(date.fromisoformat(start)).isoformat(), want, start)

    def test_health_never_waits_past_the_91st_day(self):
        d = date(2027, 1, 1)
        for n in range(1500):
            start = d + timedelta(days=n)
            self.assertLessEqual((be.health_on(start) - start).days, 91, start)

    def test_401k_is_the_first_plan_quarter_after_a_year(self):
        for start, want in (("2027-01-15", "2028-04-01"), ("2025-12-26", "2027-01-01"), ("2024-07-19", "2025-10-01"),
                            ("2025-01-01", "2026-01-01"), ("2025-01-02", "2026-01-01"), ("2024-02-29", "2025-04-01")):
            self.assertEqual(be.k401_on(date.fromisoformat(start), None).isoformat(), want, start)

    def test_401k_waits_for_the_21st_birthday(self):
        start = date(2026, 1, 5)
        self.assertEqual(be.k401_on(start, date(2006, 5, 2)), date(2027, 7, 1))
        self.assertEqual(be.k401_on(start, date(1990, 5, 2)), date(2027, 4, 1))


class Pass(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        db = self.db = database.SessionLocal()
        for m in (models.Task, models.NexusNotification, models.TimePunch, models.NexusEmployee, models.HrEntity,
                  models.HrDepartment, models.NexusSetting, models.TaskProject, models.TaskDeleteLog):
            db.query(m).delete()
        db.add(models.HrEntity(id=CO, name="Greens Test", country="US", hr_contact_email=HR,
                               registered_address="1 Main St, San Clemente, CA 92672"))
        db.add(models.HrEntity(id=IN, name="India Test", country="IN", hr_contact_email=HR))
        self.person("hana.hr", start="2015-01-05")
        db.commit()
        cache.settings_config.invalidate(hrc._SETTINGS_KEY)
        self.mails = []
        self.notes = []
        self._note, esign._graph_send_mail = esign._graph_send_mail, lambda **k: self.notes.append(k)
        self._send, graph_mail.send_mail = graph_mail.send_mail, lambda **k: self.mails.append(k)
        self._today = hr_probation._today

    def tearDown(self):
        graph_mail.send_mail, hr_probation._today, esign._graph_send_mail = self._send, self._today, self._note
        self.db.close()

    def person(self, key, start="2025-12-26", **kw):
        first, last = (key.split(".") + [""])[:2]
        row = {"company": CO, "status": "active", "employment_type": "full_time", "personal": {"dob": "1990-05-02"}, **kw}
        self.db.add(models.NexusEmployee(id=f"e-{key}", work_email=key + D, first_name=first.title(), last_name=last.title(),
                                         employee_code=key, start_date=start, **row))
        self.db.commit()

    def hours(self, key, first, days, each=8):
        d, n = date.fromisoformat(first), 0
        while n < days:
            if d.weekday() < 5:
                for kind, h in (("in", 9), ("out", 9 + each)):
                    self.db.add(models.TimePunch(id=f"{key}{d}{kind}", employee_email=key + D, kind=kind, voided=0,
                                                 at=f"{d}T{h:02d}:00:00", local_date=d.isoformat(), tz_offset_min=0))
                n += 1
            d += timedelta(days=1)
        self.db.commit()

    def run_on(self, day):
        hr_probation._today = lambda: date.fromisoformat(day)
        self.mails.clear()
        self.notes.clear()
        be.run_daily()
        self.db.expire_all()
        return self.mails

    def tasks(self):
        return {t.title: t for t in self.db.query(models.Task).all()}

    def test_vacation_is_a_task_a_bell_and_an_email_then_once_more_on_the_day(self):
        self.person("mia.stone")
        hrc.save_config(self.db, {"k401Eligible": {"enabled": False}}, {"email": HR})
        self.assertEqual(self.run_on("2026-12-11"), [])                      # 15 days ahead
        mails = self.run_on("2026-12-12")
        t = self.tasks()["Start Vacation in QuickBooks - Mia Stone"]
        self.assertEqual((t.assignee_emails, t.due_on, t.origin_ref), ([HR], "2026-12-26", "person:e-mia.stone"))
        self.assertIn("0:01:09 for every hour (40 hours a year)", t.description)
        self.assertEqual((len(mails), mails[0]["to"]), (1, [HR]))
        self.assertIn("12/26/2026", mails[0]["html"])
        self.assertNotIn("2026-12-26", mails[0]["html"])                      # US dates only
        bell = self.db.query(models.NexusNotification).filter_by(type=be.NTYPE).one()
        self.assertEqual((bell.recipient, bell.ref_id), (HR, t.id))
        self.assertTrue(be.owed(self.db, bell))
        self.assertFalse(self.run_on("2026-12-13"))   # never daily
        self.assertTrue(any("Eligible now and still open" in m["html"] for m in self.run_on("2026-12-26")))
        self.assertFalse(any("Eligible now" in m["html"] for m in self.run_on("2026-12-27")))
        self.assertEqual(sum("Vacation" in x for x in self.tasks()), 1)

    def test_a_done_or_deleted_task_is_hr_s_answer(self):
        self.person("mia.stone")
        self.run_on("2026-12-20")
        t = self.tasks()["Start Vacation in QuickBooks - Mia Stone"]
        t.completed = True
        self.db.commit()
        bell = self.db.query(models.NexusNotification).filter_by(ref_id=t.id).one()
        self.assertFalse(be.owed(self.db, bell))
        self.assertFalse(any("Vacation" in m["html"] for m in self.run_on("2026-12-26")))
        self.assertEqual(sum("Vacation" in x for x in self.tasks()), 1)

    def test_every_later_level_is_asked_too(self):
        self.person("ann.three", start="2024-01-20")
        self.person("bob.five", start="2022-01-20")
        self.run_on("2027-01-10")
        got = self.tasks()
        self.assertIn("0:02:18", got["Raise Vacation in QuickBooks - Ann Three"].description)
        self.assertIn("0:03:28", got["Raise Vacation in QuickBooks - Bob Five"].description)

    def test_401k_says_the_hours_and_an_exempt_person_has_none(self):
        self.person("mia.stone")
        self.hours("mia.stone", "2025-12-29", 200)
        self.person("eve.exempt", time_tracking_exempt=1, personal={})
        self.run_on("2026-12-20")
        got = self.tasks()
        mia = got["Offer 401(k) - Mia Stone"]
        self.assertIn("Nexus shows 1,600 hours", mia.description)
        self.assertIn("on 01/01/2027", mia.description)
        self.assertEqual(mia.due_on, "2026-12-25")
        self.assertIn("keep no Time Sheet", got["Offer 401(k) - Eve Exempt"].description)
        self.assertIn("No date of birth", got["Offer 401(k) - Eve Exempt"].description)

    def test_short_of_1000_hours_is_a_check_and_a_later_look(self):
        self.person("pat.part", start="2025-03-10", employment_type="part_time")
        self.hours("pat.part", "2025-03-10", 100, each=5)
        self.run_on("2026-03-05")                                           # the year is not over
        self.assertEqual([x for x in self.tasks() if "401" in x], [])
        self.run_on("2026-03-10")
        t = self.tasks()["Check 401(k) Hours - Pat Part"]
        self.assertIn("500 hours from 03/10/2025 to 03/09/2026", t.description)
        self.assertIn("again for 01/01/2027", t.description)
        self.run_on("2026-04-01")
        self.assertEqual(self.tasks()["Check 401(k) Hours - Pat Part"].deleted_at or "", "")
        self.hours("pat.part", "2026-04-02", 180, each=6)
        self.run_on("2026-12-15")
        self.assertIn("Nexus shows 1,080 hours", self.tasks()["Offer 401(k) - Pat Part"].description)

    def test_who_is_asked_about(self):
        self.person("gus.guest", start="2026-10-05", identity_type="guest")  # our employee, signs in as a guest
        self.person("con.tractor", start="2026-10-05", employment_type="contractor")
        self.person("ina.india", start="2026-10-05", company=IN)
        self.person("tex.austin", start="2026-10-05", state="TX")               # California employees only
        self.person("lee.left", start="2026-10-05", status="offboarded")
        self.person("noc.ompany", start="2026-10-05", company="")
        self.person("part.timer", start="2026-10-05", employment_type="part_time")
        self.run_on("2026-12-05")
        self.assertEqual(sorted(self.tasks()), ["Offer Health Insurance - Gus Guest", "Offer Health Insurance - Part Timer"])
        self.assertIn("30 or more hours", self.tasks()["Offer Health Insurance - Part Timer"].description)

    def test_every_anniversary_is_congratulated_once(self):
        self.person("ann.three", start="2024-01-20")
        self.person("gus.guest", start="2023-01-20", identity_type="guest")
        self.person("jan.first", start="2024-01-01")                          # "some time that year"
        self.person("tex.austin", start="2024-01-20", state="TX")
        self.person("con.tractor", start="2024-01-20", employment_type="contractor")
        self.run_on("2027-01-19")
        self.assertEqual(self.notes, [])
        self.run_on("2027-01-20")
        got = {n["to_email"].split("@")[0]: n for n in self.notes}
        self.assertEqual(sorted(got), ["ann.three", "gus.guest"])
        self.assertEqual(got["ann.three"]["subject"], "Happy 3-Year Work Anniversary, Ann!")
        self.assertIn("you now earn up to 80 hours a year", got["ann.three"]["html"])
        self.assertEqual(got["ann.three"]["display_name"], "Human Resources, Greens Test")
        self.assertNotIn("vacation", got["gus.guest"]["html"])                 # four years: nothing goes up
        self.assertEqual(self.db.query(models.NexusNotification).filter_by(type="work_anniversary").count(), 2)
        self.run_on("2027-01-21")
        self.assertEqual(self.notes, [])
        hrc.save_config(self.db, {"anniversaryNote": {"enabled": False}}, {"email": HR})
        self.run_on("2028-01-20")
        self.assertEqual(self.notes, [])

    def test_the_first_morning_asks_only_about_the_last_weeks(self):
        self.person("old.timer", start="2016-03-01")
        self.person("jeff.recent", start="2026-09-17")                       # coverage from 12/01
        self.person("marlon.past", start="2026-09-02")                       # from 11/01
        mails = self.run_on("2026-12-31")
        self.assertEqual(list(self.tasks()), ["Offer Health Insurance - Jeff Recent"])
        self.assertEqual(self.tasks()["Offer Health Insurance - Jeff Recent"].due_on, "2026-12-31")
        self.assertEqual(len(mails), 1)

    def test_one_email_a_morning(self):
        self.person("mia.stone")
        self.person("ty.van", start="2026-10-05")
        mails = self.run_on("2026-12-31")
        self.assertEqual([m["subject"] for m in mails], ["3 Benefit Steps for HR"])

    def test_leaving_and_a_corrected_start_date(self):
        self.person("ty.van", start="2026-10-05")
        self.run_on("2026-12-05")
        emp = self.db.get(models.NexusEmployee, "e-ty.van")
        emp.start_date = "2026-10-06"                                          # still 01/01: nothing new
        self.db.commit()
        self.assertEqual(self.run_on("2026-12-06"), [])
        emp.start_date = "2026-11-10"                                          # coverage moves to 02/01
        self.db.commit()
        self.run_on("2026-12-07")
        live = self.db.query(models.Task).filter(models.Task.deleted_at == "").count()
        self.assertEqual(live, 0)
        self.run_on("2027-01-05")
        self.assertEqual(self.db.query(models.Task).filter(models.Task.deleted_at == "").one().due_on, "2027-01-25")
        emp.status = "offboarded"
        self.db.commit()
        self.run_on("2027-01-06")
        self.assertEqual(self.db.query(models.Task).filter(models.Task.deleted_at == "").count(), 0)

    def test_hr_can_switch_one_off_and_move_the_days(self):
        self.person("mia.stone")
        hrc.save_config(self.db, {"vacationEligible": {"enabled": False}, "k401Eligible": {"leadDays": 5}}, {"email": HR})
        self.run_on("2026-12-26")
        self.assertEqual(list(self.tasks()), [])
        self.run_on("2026-12-27")
        self.assertEqual(list(self.tasks()), ["Offer 401(k) - Mia Stone"])
        with self.assertRaises(hrc.ReminderConfigError):
            hrc.validate({"healthEligible": {"leadDays": 200}})


if __name__ == "__main__":
    unittest.main()
