"""The two setup emails (hr_setup_email.py) and the required courses behind them
(hr_onboarding_training.py): who reads what, who takes what, and what ticks."""
import json
import re
import types
import unittest

import _testdb  # noqa: F401

import hr_checklists as hc
import hr_life_email as letter
import hr_onboarding_training as tr
import hr_reminder_config
import hr_setup_email as m
import kb_daily
from database import Base, SessionLocal, engine
from models import (HrChecklist, HrChecklistItem, HrChecklistTemplate, HrEntity, HrLifeEvent, KbCourse, KbCourseAssignment, KbCourseProgress,
                    KbPlanAssignment, KbTrainingPlan, NexusEmployee, NexusSetting)

HR, ME = "carla@greensglobal.com", "neil@greensglobal.com"
EVERYONE = {"Nexus Fundamentals", "Nexus Tasks", "Nexus Tickets"}
BY_DEPARTMENT = {
    "Operations": {"Cubby Fundamentals", "Self-Storage Fundamentals", "RV & Boat Storage Fundamentals", "Nexus Operations"},
    "IT": {"Egnyte", "IT Fundamentals", "Networking Fundamentals", "Nexus IT"},
    "Accounting": {"Egnyte", "Intacct Fundamentals at Greens", "Nexus Accounting"},
    "Administration": {"Egnyte"},
    "Construction": set(),
}


def words(html):
    return re.sub(r"<style.*?</style>|<[^>]+>", " ", html, flags=re.S)


class Base_(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        Base.metadata.create_all(engine)

    def setUp(self):
        self.db = SessionLocal()
        for t in (HrChecklistItem, HrChecklist, HrChecklistTemplate, KbCourseProgress, KbCourseAssignment, KbPlanAssignment, KbTrainingPlan,
                  KbCourse, NexusEmployee, HrEntity, NexusSetting):
            self.db.query(t).delete()
        self.db.add_all([
            HrEntity(id="ov", name="Oversite Management, Inc", legal_name="Oversite Management, Inc.", country="US", region="CA", hr_contact_email=HR),
            HrEntity(id="gg", name="Greens Global", legal_name="Greens Global Inc", country="US", region="CA", physical_address="910 S. El Camino Real"),
            HrEntity(id="in", name="GGCon Pvt. Ltd (India)", legal_name="GGCon Pvt. Ltd (India)", country="IN", hr_contact_email=HR),
            HrEntity(id="aa", name="Aarav Construction", legal_name="MCD Service, Inc.", country="US", region="CA", hr_contact_email=HR),
            NexusEmployee(id="me", first_name="Neil", last_name="K", work_email=ME, status="active"),
            NexusEmployee(id="h", first_name="Carla", last_name="Ruiz", work_email=HR, status="active"),
            NexusEmployee(id="g", first_name="Luis", last_name="Ortega", work_email="luis@greensstorage.com", phone="(949) 555-0171", status="active"),
        ])
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def person(self, **kw):
        base = dict(id="n", first_name="Maya", last_name="Torres", status="onboarding", start_date="2099-01-05", employment_type="full_time",
                    country="US", state="CA", manager_email="luis@greensstorage.com", company="ov", department="Operations",
                    job_title="Site Manager I", work_email="maya@greensstorage.com")
        e = NexusEmployee(**{**base, **kw})
        self.db.add(e)
        self.db.commit()
        return e

    def contractor(self, **kw):
        return self.person(**{**dict(company="in", department="IT", job_title="IT Associate", work_email="r@greensglobal.com",
                                     employment_type="contractor", country="IN", state=""), **kw})

    def seed(self, publish=True):
        made = tr.seed_paths(self.db, ME)
        if publish:
            self.db.query(KbCourse).update({"status": "published"})
            self.db.commit()
        return made

    def pages(self, e):
        c = m.context_for(self.db, e)
        return c, m.account_ready(c)[1], m.setup_guide(c)[1]


class Emails(Base_):
    def test_a_storage_hire_reads_greens_storage_and_their_company(self):
        self.seed()
        _c, account, guide = self.pages(self.person())
        self.assertIn("Your Greens Storage email", account)
        self.assertIn("Oversite Management, Inc.", account)
        for word in ("Cubby", "Punch in", "Employee Handbook", "private window", "training is paid time", "Nexus Operations"):
            self.assertIn(word, guide)

    def test_only_oversites_operations_team_reads_greens_storage(self):
        for i, (dept, box) in enumerate((("Accounting", "n@greensstorage.com"), ("Medical", "n2@scmedicenter.com"), ("Child Care", "n3@greensstorage.com"))):
            _c, account, guide = self.pages(self.person(id=f"d{i}", department=dept, work_email=box))
            for page in (account, guide):
                self.assertNotIn("Greens Storage", page)
                self.assertNotIn("Medi-Center", page)
                self.assertIn("Oversite Management", page)
        _c, account, _g = self.pages(self.person(id="gg", company="gg", department="Operations", work_email="o@greensglobal.com"))
        self.assertNotIn("Greens Storage", account)

    def test_an_aarav_hire_reads_aarav_with_the_legal_name_once(self):
        _c, account, guide = self.pages(self.person(company="aa", department="Construction", work_email="d@aaravconstruction.com"))
        self.assertIn("Aarav Construction (MCD Service, Inc.)", account)
        self.assertNotIn("Nobody at MCD", account)
        self.assertNotIn("MCD Service, Inc.</span>", guide)

    def test_a_ggcon_hire_gets_the_greens_global_message(self):
        self.seed()
        c, account, guide = self.pages(self.contractor())
        for page in (account, guide):
            self.assertNotIn("ggcon", page.lower())
            self.assertIn("Greens Global", page)
            self.assertIn("910 S. El Camino Real", page)
            self.assertIn("hr@greensglobal.com", page)
        self.assertEqual(c["missing"], [])

    def test_the_all_set_email_speaks_as_greens_global_too(self):
        import types
        kw = dict(role="subject", first_name="Rohan", company="GGCon Pvt. Ltd (India)", location="", inputs={"worker_type": "contractor"}, pay={},
                  manager="", note="", docs=[], link="#", sender={"name": "Carla", "entity": "GGCon Pvt. Ltd (India)", "email": HR},
                  party=types.SimpleNamespace(kind="external", name="", email="", token=""), contacts=[],
                  req=types.SimpleNamespace(entity_id="in", created_at="", id="r", title="Packet", created_by=HR, verify_token="", expires_on=""))
        self.assertNotIn("ggcon", letter.compose("hire", stage="completed", **kw)[1].lower())
        self.assertIn("GGCon", letter.compose("hire", stage="invite", **kw)[1])       # the document's own company, while signing

    def test_a_contractor_is_never_called_an_employee(self):
        self.seed()
        _c, account, guide = self.pages(self.contractor())
        for page in (words(account), words(guide)):
            for word in ("employ", "benefits", "time off", "paystub", "family", "punch in", "handbook", "paid time"):
                self.assertNotIn(word, page.lower())
        self.assertIn("Independent Contractor", account)
        self.assertIn("Your time and invoices", guide)

    def test_both_emails_name_the_manager_it_support_and_hr_last(self):
        for i, (e, box) in enumerate(((dict(), "hr@oversitemanagement.com"), (dict(company="aa", department="Construction"), "hr@aaravconstruction.com"),
                                      (dict(company="gg"), "hr@greensglobal.com"),
                                      (dict(company="in", department="IT", employment_type="contractor"), "hr@greensglobal.com"))):
            c, account, guide = self.pages(self.person(id=f"n{i}", work_email=f"n{i}@greensglobal.com", **e))
            self.assertEqual(c["missing"], [])
            for page in (account, guide):
                for text in ("f you cannot sign in", "Ankush Narkhede", "ankush.narkhede@greensglobal.com", "(760) 227-6677", "IT Support",
                             "primary point of contact", "luis@greensstorage.com", "(949) 555-0171"):
                    self.assertIn(text, page)
                people = page[page.index("Your People"):]
                self.assertLess(people.index("Luis"), people.index("Ankush"))
                self.assertLess(people.index("Ankush"), people.index("Charmi Desai"))
                self.assertLess(people.index("Charmi Desai"), people.index(box))
                self.assertNotIn("tel:", people[people.index(box):])             # HR has no phone number
                self.assertNotIn("Carla", page)                                  # the name is set in one place, not read from the company
                self.assertNotRegex(words(page).strip()[-900:], r"\bIT\s*$")

    def test_a_missing_manager_is_reported(self):
        c = m.context_for(self.db, self.person(company="gg", manager_email=""))
        self.assertEqual(c["missing"], ["manager"])

    def test_no_password_and_no_company_systems_in_the_personal_email(self):
        _c, account, _g = self.pages(self.person())
        for word in ("onetimesecret", "Cubby", "Egnyte", "cloud.greensglobal.com", "storlogix"):
            self.assertNotIn(word, account)

    def test_the_password_comes_by_email_and_waits_on_nobody(self):
        for e in (self.person(), self.contractor(id="c")):
            text = " ".join(words(self.pages(e)[1]).split())
            step = text.split("Use your temporary password")[1].split("Open Nexus")[0]
            self.assertIn("to your personal email", step)
            self.assertIn("permanent Microsoft password", step)
            self.assertNotIn("Ankush", step)
            self.assertNotIn("will call you", text)

    def test_the_footer_strip_names_nobody(self):
        for page in self.pages(self.person())[1:]:
            strip = page[page.index("Keep Your Account Safe"):]
            self.assertNotIn("nkush", strip)
            self.assertNotIn("IT Support", strip)

    def test_the_iphone_app_link_waits_for_its_release(self):
        e = self.person()
        self.assertNotIn(m.IOS_APP, self.pages(e)[2])
        self.assertIn("Add to Home Screen", self.pages(e)[2])
        hr_reminder_config.save_config(self.db, {"iphoneApp": {"enabled": True}}, {"email": ME})
        self.assertIn(m.IOS_APP, self.pages(e)[2])
        self.assertNotIn("Add to Home Screen", self.pages(e)[2])

    def test_offer_and_packet_emails_are_from_human_resources(self):
        base = {"name": "Carla Ruiz", "email": HR, "phone": "(949) 555-0100", "title": "Controller", "entity": "x", "entityAddress": "", "entityLogo": ""}
        for ent, stage, frm, box in (("ov", "invite", "Oversite Management", "hr@oversitemanagement.com"), ("aa", "invite", "Aarav Construction", "hr@aaravconstruction.com"),
                                     ("in", "completed", "Greens Global", "hr@greensglobal.com"), ("in", "invite", "GGCon Pvt. Ltd (India)", "hr@greensglobal.com")):
            for kind in ("offer", "hire"):
                ev = HrLifeEvent(id=f"{ent}{stage}{kind}", kind=kind, entity_id=ent, subject_email="maya@example.com", inputs={"job_title": "Analyst"})
                self.db.add(ev)
                self.db.commit()
                req = types.SimpleNamespace(id="", link_kind="life_event", link_id=ev.id, entity_id=ent, created_by=HR, created_at="", title="Packet", verify_token="",
                                            expires_on="", message="Welcome!", documents=[])
                party = types.SimpleNamespace(id="p", kind="external", name="Maya Torres", email="maya@example.com", token="", role_key="employee", ordinal=1)
                s = letter.email_sender(self.db, req, party, stage, base)
                name = "GGCon Pvt. Ltd (India)" if ent == "in" and kind == "offer" else frm     # an offer signed is not the packet signed
                self.assertEqual((s["from"], s["email"]), (f"Human Resources, {name}", box))
                html = letter._event_email(self.db, req, party, base, "#", stage)[1]
                close = html[html.index("Warm regards"):]
                self.assertIn("Human Resources", close)
                self.assertIn(name, close)
                self.assertNotIn("Carla", html)
                self.assertNotIn("555-0100", html)
                other = types.SimpleNamespace(email="someone@else.com")
                self.assertIsNone(letter.email_sender(self.db, req, other, stage, base))
                self.db.delete(ev)
                self.db.commit()

    def test_each_email_shows_its_onboarding_step(self):
        _c, account, guide = self.pages(self.person())
        for page, step, ticks in ((account, 3, 2), (guide, 4, 3)):
            self.assertIn(f"Onboarding Step {step} of 4", page)
            self.assertEqual(page.count("&#10003;"), ticks)
            for name in ("Offer", "Paperwork", "Account", "First Day"):
                self.assertIn(f">{name}</td>", page)
            self.assertNotIn("border-radius:12px 0 0 12px", page)        # no box with a side bar, ever

    def test_an_access_step_marked_not_needed_drops_the_app(self):
        e = self.person()
        self.db.add_all([HrChecklist(id="c", employee_id="n", kind="onboarding", status="open"),
                         HrChecklistItem(id="ci", checklist_id="c", key="ROW-7C0CFE", status="na")])
        self.db.commit()
        self.assertNotIn("Egnyte", self.pages(e)[2])

    def test_what_a_person_typed_is_escaped_and_no_em_dashes(self):
        self.seed()
        _c, account, guide = self.pages(self.person(first_name="<b>Maya</b>", job_title="<script>x</script>"))
        for page in (account, guide):
            for never in ("<b>Maya", "<script>", "\u2014", "2099-01-05"):
                self.assertNotIn(never, page)


class Training(Base_):
    def test_every_department_takes_neils_list_employee_or_contractor(self):
        self.seed()
        for i, (dept, extra) in enumerate(BY_DEPARTMENT.items()):
            for kind in ("full_time", "contractor"):
                e = self.person(id=f"{i}{kind}", department=dept, employment_type=kind, work_email=f"{i}{kind}@greensglobal.com")
                self.assertEqual({c["title"] for c in tr.required(self.db, e)}, EVERYONE | extra, dept)

    def test_the_seed_runs_once_and_drafts_what_does_not_exist(self):
        self.db.add(KbCourse(id="nf", title="Nexus Fundamentals", status="published", lessons="[]"))
        self.db.commit()
        made = self.seed(publish=False)
        self.assertNotIn("Nexus Fundamentals", made["drafts"])
        self.assertIn("Nexus Tasks", made["drafts"])
        self.assertEqual([c["title"] for c in tr.required(self.db, self.person())], ["Nexus Fundamentals"])      # a draft is never asked for
        self.assertEqual(tr.seed_paths(self.db, ME), {"paths": [], "drafts": []})

    def test_ai_fundamentals_reaches_offices_managers_and_principals_once(self):
        course = KbCourse(id="ai", title=tr.AI_COURSE, status="draft", lessons="[]")
        self.db.add(course)
        self.db.commit()
        self.assertIsNone(tr.seed_ai_paths_once(self.db, ME))     # never before the course is live
        course.status = "published"
        who = [("Accounting", "Bookkeeper", True), ("IT", "IT Associate", True), ("Development", "Development Manager", True),
               ("Administration", "Principal", True), ("Operations", "Site Manager I", True), ("Construction", "Construction Manager", True),
               ("Education", "Managing Principal", True), ("", "Principal", True),
               ("Operations", "Assistant Site Manager I", False), ("Construction", "Construction Associate", False), ("Medical", "Medical Assistant", False)]
        for i, (dept, title, _) in enumerate(who):
            self.person(id=f"p{i}", department=dept, job_title=title, work_email=f"p{i}@greensglobal.com", start_date="2020-01-06", status="active")
        self.assertEqual(len(tr.seed_ai_paths_once(self.db, ME)), 2)
        self.assertIsNone(tr.seed_ai_paths_once(self.db, ME))
        kb_daily.run_rules(self.db)
        asked = sorted(a.user_email for a in self.db.query(KbPlanAssignment).all())
        self.assertEqual(asked, sorted(f"p{i}@greensglobal.com" for i, w in enumerate(who) if w[2]))   # each once, and nobody else
        self.assertEqual({a.course_id for a in self.db.query(KbCourseAssignment).all()}, {"ai"})

    def test_the_facility_path_keeps_its_own_courses(self):
        self.db.add_all([KbCourse(id=i, title=t, status="published", lessons="[]") for i, t in (("nf", "Nexus Fundamentals"), ("cs", "Customer Service"))])
        self.db.add(KbTrainingPlan(id="p", name="New Hire: Facility Team", kind="onboarding", active=True, due_days=30, created_by=ME, created_at="2026-11-05",
                                   audience='{"departments": ["Operations"]}', items='[{"kind":"course","id":"nf"},{"kind":"course","id":"cs"}]'))
        self.db.commit()
        self.seed()
        ids = [i["id"] for i in json.loads(self.db.get(KbTrainingPlan, "p").items)]
        self.assertIn("cs", ids)
        self.assertNotIn("nf", ids)                  # everyone's path carries it

    def test_each_course_is_a_checklist_step_that_ticks_when_passed(self):
        self.seed()
        e = self.contractor()
        cl = hc.start(self.db, e, "onboarding", by=ME, notify=False)
        self.db.commit()
        steps = {i.title: i for i in self.db.query(HrChecklistItem).filter(HrChecklistItem.checklist_id == cl.id, HrChecklistItem.phase == "Required Training")}
        self.assertEqual(set(steps), {f"Course: {t}" for t in EVERYONE | BY_DEPARTMENT["IT"]})
        it = steps["Course: Nexus Fundamentals"]
        self.assertEqual((it.owner_role, it.status), ("employee", "open"))
        cid = it.signal.split(":")[1]
        self.db.add(KbCourseProgress(id="pr", course_id=cid, user_email=e.work_email, passed=True, completed_at="2099-01-06T00:00:00Z"))
        self.db.commit()
        hc.sync(self.db, cl, e)
        self.assertEqual((it.status, it.done_by), ("done", "Nexus"))
        self.assertEqual(steps["Course: Egnyte"].status, "open")

    def test_a_course_published_later_joins_open_checklists_and_training(self):
        self.seed(publish=False)
        self.db.query(KbCourse).filter(KbCourse.title == "Nexus Fundamentals").update({"status": "published"})
        self.db.commit()
        e = self.person(start_date=kb_daily.kb_core.today())
        cl = hc.start(self.db, e, "onboarding", by=ME, notify=False)
        self.db.commit()
        kb_daily.run_rules(self.db)
        n = lambda: self.db.query(KbCourseAssignment).filter(KbCourseAssignment.user_email == e.work_email).count()      # noqa: E731
        self.assertEqual(n(), 1)
        self.db.query(KbCourse).filter(KbCourse.title == "Nexus Tasks").update({"status": "published"})
        self.db.commit()
        kb_daily.run_rules(self.db)
        hc.reconcile(self.db, cl, e)
        self.assertEqual(n(), 2)
        titles = [i.title for i in self.db.query(HrChecklistItem).filter(HrChecklistItem.checklist_id == cl.id)]
        self.assertIn("Course: Nexus Tasks", titles)
        self.assertEqual(kb_daily.run_rules(self.db), 0)

    def test_nobody_already_here_is_pulled_in(self):
        self.seed()
        self.assertEqual(tr.required(self.db, self.person(start_date="2026-01-05")), [])


if __name__ == "__main__":
    unittest.main()
