"""The offer, as agreed on the 12/18/2026 call (Neil, Charmi, Pranshu):

- it comes from whoever is hiring - any named Nexus person - not only the
  head of HR or the department head;
- the hours print in the hire's own time zone, the company's beside them;
- a one-off document picked on the offer rides with the hiring packet, and
  the role's own documents are untouched;
- the signing page names, and shows, who the offer comes from.

    python -m pytest test_offer_screen_dec18.py
"""
import os
import tempfile
import unittest
from types import SimpleNamespace

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import database  # noqa: E402
import models  # noqa: E402
import hr_life_events as hle  # noqa: E402
import hr_life_email  # noqa: E402
import hr_packet_docs as hpd  # noqa: E402

CO = "co-dec18"
HR_HEAD, MANAGER, GONE = "hana@x.com", "val@x.com", "gone@x.com"


class OfferScreenTests(unittest.TestCase):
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
        self.db = database.SessionLocal()
        for m in (models.HrEntity, models.HrDepartment, models.NexusEmployee, models.HrCandidate, models.HrLifeEvent,
                  models.DocTemplate):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=CO, name="Dec Co", hr_contact_email=HR_HEAD, country="US"))
        for i, (email, first, status) in enumerate(((HR_HEAD, "Hana", "active"), (MANAGER, "Valinda", "active"),
                                                    (GONE, "Gus", "terminated"))):
            self.db.add(models.NexusEmployee(id=f"e{i}", work_email=email, first_name=first, last_name="Lee",
                                             job_title="Area Manager" if email == MANAGER else "", company=CO,
                                             status=status, photo_url="https://x.test/val.jpg" if email == MANAGER else ""))
        self.db.add(models.HrCandidate(id="c1", first_name="Jane", last_name="Doe", email="jane@gmail.com", company=CO,
                                       role_title="Analyst", department="Accounting", stage="decision"))
        self.db.commit()
        self.cand = self.db.query(models.HrCandidate).first()

    def tearDown(self):
        self.db.close()

    def _details(self, **kw):
        return hle.offer_details(self.db, self.cand, {"worker_type": "employee", "start_date": "2030-11-04",
                                                      "offer_expires": "2030-10-28",
                                                      "backup_manager_email": HR_HEAD, **kw})

    # ── who it comes from ──
    def test_a_named_person_sends_the_offer(self):
        d = self._details(offer_from="person", offer_from_email=" Val@X.com ")
        self.assertEqual((d["offer_from"], d["offer_from_email"]), ("person", MANAGER))
        self.assertEqual(hpd.event_values(self.db, "offer", d)["signatory"], "Valinda Lee, Area Manager")

    def test_someone_who_left_or_nobody_is_refused(self):
        for email in (GONE, "", "stranger@gmail.com"):
            with self.assertRaises(hle.PacketError) as e:
                self._details(offer_from="person", offer_from_email=email)
            self.assertIn("Pick who the offer comes from", str(e.exception))

    def test_the_signing_page_and_email_name_and_show_them(self):
        d = self._details(offer_from="person", offer_from_email=MANAGER)
        self.db.add(models.HrLifeEvent(id="ev1", kind="offer", status="sent", entity_id=CO, candidate_id="c1",
                                       subject_name="Jane Doe", subject_email="jane@gmail.com", inputs=d,
                                       created_by=HR_HEAD))
        self.db.commit()
        req = SimpleNamespace(link_kind="life_event", link_id="ev1", entity_id=CO, created_by=HR_HEAD)
        sender = hr_life_email.offer_sender(self.db, req)
        self.assertEqual((sender["name"], sender["email"], sender["photo"]),
                         ("Valinda Lee", MANAGER, "https://x.test/val.jpg"))
        # Anything that is not an offer keeps the envelope's own sender.
        self.assertIsNone(hr_life_email.offer_sender(self.db, SimpleNamespace(link_kind="", link_id="", entity_id=CO)))

    # ── manager and backup manager (Pranshu, 12/18/2026) ──
    def test_the_backup_manager_goes_on_the_profile_and_nowhere_else(self):
        from routers.hr import create_employee_from_candidate
        d = self._details(manager_email=MANAGER, backup_manager_email=" Hana@X.com ", offer_from="person", offer_from_email=MANAGER)
        self.assertEqual((d["manager_email"], d["backup_manager_email"]), (MANAGER, HR_HEAD))
        emp = create_employee_from_candidate(self.db, self.cand, HR_HEAD, d)
        self.assertEqual((emp.manager_email, emp.backup_manager_email), (MANAGER, HR_HEAD))
        # Never printed and never emailed: the letter's values and the offer email carry the manager alone.
        self.assertNotIn("Hana", " ".join(str(v) for v in hpd.event_values(self.db, "offer", d).values()))
        _, html = hr_life_email.compose("offer", stage="invite", role="subject", first_name="Jane", company="Dec Co",
                                        location="", inputs=d, pay={}, manager="Valinda Lee", note="", docs=[],
                                        link="https://x/s", sender={"name": "Valinda Lee", "email": MANAGER, "title": "",
                                                                     "phone": "", "entity": "Dec Co", "entityAddress": ""},
                                        party=SimpleNamespace(name="Jane Doe", email="jane@gmail.com", id="p1"),
                                        req=SimpleNamespace(id="", expires_on="", entity_id=CO, title="Offer", created_at=""))
        self.assertIn("Valinda Lee", html)
        self.assertNotIn("Hana", html)

    def test_a_backup_manager_who_is_the_manager_or_a_stranger_is_refused(self):
        with self.assertRaises(hle.PacketError) as e:
            self._details(manager_email=MANAGER, backup_manager_email=MANAGER)
        self.assertIn("someone other than the manager", str(e.exception))
        with self.assertRaises(hle.PacketError) as e:
            self._details(manager_email=MANAGER, backup_manager_email="stranger@gmail.com")
        self.assertIn("backup manager must be someone in Nexus People", str(e.exception))

    def test_an_offer_needs_a_backup_manager(self):
        with self.assertRaises(hle.PacketError) as e:
            self._details(backup_manager_email="")
        self.assertIn("Pick the backup manager", str(e.exception))

    def test_an_hourly_offer_reaches_people_as_bi_weekly(self):
        pay = hle.clean_pay({"base": 20, "payBasis": "hourly"})
        self.assertEqual(hle.compensation_from_pay(pay, "2030-11-04")["frequency"], "biweekly")
        # A salary keeps its own, one of the older choices included.
        for freq in ("monthly", "biweekly", "weekly"):
            pay = hle.clean_pay({"base": 4000, "payBasis": "salary", "frequency": freq})
            self.assertEqual(hle.compensation_from_pay(pay, "2030-11-04")["frequency"], freq)

    def test_pacific_reads_pdt_in_summer_by_itself(self):
        d = self._details(country="US", region="CA", start_date="2030-07-01", offer_expires="2030-06-20")
        t = hpd.timings({**d, "work_start": "09:00", "work_end": "17:00", "work_days": ["mon"]})
        self.assertEqual(t["work_hours"], "9:00 AM - 5:00 PM PDT")

    def test_the_ticked_locations_reach_the_email(self):
        d = self._details(work_location="Hybrid - Escondido (GSE), Poway Yard")
        d["job_title"] = "Analyst"
        _, html = hr_life_email.compose("offer", stage="invite", role="subject", first_name="Jane", company="Dec Co",
                                        location="1 Company Rd", inputs=d, pay={}, manager="", note="", docs=[],
                                        link="https://x/s", sender={"name": "Valinda Lee", "email": MANAGER, "title": "",
                                                                     "phone": "", "entity": "Dec Co", "entityAddress": ""},
                                        party=SimpleNamespace(name="Jane Doe", email="jane@gmail.com", id="p1"),
                                        req=SimpleNamespace(id="", expires_on="", entity_id=CO, title="Offer", created_at=""))
        self.assertIn("Hybrid - Escondido (GSE), Poway Yard", html)
        self.assertNotIn("1 Company Rd", html)

    # ── the hours, on the hire's clock ──
    def test_a_california_hire_at_a_california_company_reads_one_clock(self):
        d = self._details(country="US", region="CA")
        self.assertEqual((d["work_zone"], d["local_zone"]), ("America/Los_Angeles", "America/Los_Angeles"))
        t = hpd.timings({**d, "work_start": "09:00", "work_end": "17:00", "work_days": ["mon", "tue", "wed", "thu", "fri"]})
        self.assertEqual(t["work_schedule"], "9:00 AM - 5:00 PM PST, Monday - Friday")

    def test_an_india_hire_reads_local_hours_with_company_time_beside_them(self):
        d = self._details(country="IN", region="")
        self.assertEqual((d["work_zone"], d["local_zone"]), ("America/Los_Angeles", "Asia/Kolkata"))
        # 11/04/2030 is after the US clocks go back: 9:00 AM PST is 10:30 PM in India.
        t = hpd.timings({**d, "work_start": "09:00", "work_end": "17:00", "work_days": ["mon", "tue", "wed", "thu", "fri"]})
        self.assertEqual(t["work_hours"], "10:30 PM - 6:30 AM IST")
        self.assertEqual(t["work_schedule"], "10:30 PM - 6:30 AM IST, Monday - Friday (9:00 AM - 5:00 PM PST)")

    def test_hours_typed_in_their_own_time_print_as_typed(self):
        d = self._details(country="IN", hours_in="local")
        self.assertEqual((d["work_zone"], d["local_zone"]), ("Asia/Kolkata", "Asia/Kolkata"))
        t = hpd.timings({**d, "work_start": "11:30", "work_end": "17:00", "work_days": ["tue", "wed", "thu"]})
        self.assertEqual(t["work_schedule"], "11:30 AM - 5:00 PM IST, Tuesday - Thursday")

    def test_an_evening_shift_that_lands_on_the_next_day_moves_its_days(self):
        d = self._details(country="IN")
        t = hpd.timings({**d, "work_start": "18:00", "work_end": "22:00", "work_days": ["mon", "fri"]})
        # 6:00 PM Monday in California is 7:30 AM Tuesday in India.
        self.assertEqual(t["work_schedule"], "7:30 AM - 11:30 AM IST, Tuesday, Saturday (6:00 PM - 10:00 PM PST)")

    def test_typed_timings_and_offers_made_before_zones_are_untouched(self):
        old = {"work_start": "09:00", "work_end": "17:00", "work_days": ["mon", "tue"]}
        self.assertEqual(hpd.timings(old)["work_schedule"], "9:00 AM - 5:00 PM, Monday, Tuesday")
        d = self._details(country="IN")
        self.assertEqual(hpd.timings({**d, **old, "timings_text": "Rotating shifts"})["work_schedule"], "Rotating shifts")

    def test_the_offer_email_says_the_hours(self):
        d = self._details(country="US", region="CA")
        d.update({"work_start": "09:00", "work_end": "17:00", "work_days": ["mon", "tue", "wed", "thu", "fri"],
                  "job_title": "Analyst"})
        _, html = hr_life_email.compose("offer", stage="invite", role="subject", first_name="Jane", company="Dec Co",
                                        location="", inputs=d, pay={}, manager="", note="", docs=[], link="https://x/s",
                                        sender={"name": "Valinda Lee", "email": MANAGER, "title": "", "phone": "",
                                                "entity": "Dec Co", "entityAddress": ""},
                                        party=SimpleNamespace(name="Jane Doe", email="jane@gmail.com", id="p1"),
                                        req=SimpleNamespace(id="", expires_on="", entity_id=CO, title="Offer", created_at=""))
        self.assertIn("Working hours", html)
        self.assertIn("9:00 AM - 5:00 PM PST, Monday - Friday", html)

    # ── a one-off document ──
    def _tpl(self, tid, status="active"):
        self.db.add(models.DocTemplate(id=tid, name=tid, status=status, content={}))
        self.db.commit()

    def test_a_one_off_document_rides_with_the_packet_not_the_offer(self):
        self._tpl("t-addendum")
        d = self._details(extra_docs=["t-addendum", "t-addendum", ""])
        self.assertEqual(d["extra_docs"], ["t-addendum"])
        self.assertEqual(d["role_docs"], [])                 # kept apart from the role's own documents
        packet = SimpleNamespace(doc_template_ids=["t-nda"], team_blocks=[], role_blocks=[])
        self.assertEqual(hpd.template_ids_for(packet, d, "hire"), ["t-nda", "t-addendum"])
        self.assertNotIn("t-addendum", hpd.template_ids_for(packet, {**d, "jd_in_offer": True}, "offer"))

    def test_an_upload_belongs_to_its_own_offer_only(self):
        self.db.add(models.DocTemplate(id="t-up", name="Side letter", status=hpd.ONE_OFF, tags=["ev-1"], content={}))
        self.db.commit()
        self.assertEqual(hle.extra_docs(self.db, ["t-up"], "ev-1"), ["t-up"])
        for other in ("ev-2", ""):
            with self.assertRaises(hle.PacketError):
                hle.extra_docs(self.db, ["t-up"], other)

    def test_an_archived_or_unknown_document_is_refused(self):
        self._tpl("t-old", status="archived")
        for tid in ("t-old", "t-nope"):
            with self.assertRaises(hle.PacketError) as e:
                self._details(extra_docs=[tid])
            self.assertIn("archived or gone", str(e.exception))


if __name__ == "__main__":
    unittest.main()
