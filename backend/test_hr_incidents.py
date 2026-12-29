"""Corrective Action (Neil, 12/07/2026) - hr_incidents.py and
routers/hr_incidents.py end to end, on a throwaway database with the REAL
Nexus Sign engine (consent, one-time code, sealing).

  * employees and contractors, never a guest; nobody
    reports on themselves; only HR and the manager line may report;
  * the manager's Continue checks the report AND the level (the suggestion,
    a reason to pick another), then makes the notice Ready to Issue - nothing
    waits on HR; HR gets a copy when it is issued (Neil, 12/07/2026);
  * the exceptions go to HR first: harassment, the screening answer, three
    days of no call / no show, sick call-ins, a Final Written Warning, a
    suspension or termination; HR's check, then hands it back to issue;
    sent home by the company closes as Not an Incident;
  * HR's review and notes never reach anyone else;
  * the notice: printed (Signed, or Refused with a witness) or sent in Nexus
    Sign - the employee signs FIRST, then the manager; the PDF carries
    nothing of HR's;
  * the follow-up: Not Met starts the next write-up, linked;
  * Approvals rows and the badge.

Run with: python -m pytest test_hr_incidents.py -q
"""
import json
import os
import tempfile
import unittest
from datetime import date, timedelta

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import approvals_inbox  # noqa: E402
import auth  # noqa: E402
import database  # noqa: E402
import hr_incidents as hi  # noqa: E402
import hr_incidents_catalog as cat  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import esign  # noqa: E402
from routers import hr_incidents as api  # noqa: E402

CO, CO2 = "co-inc", "co-inc-2"
BOSS, MGR, EMP, PEER, HR, FARHR, CON, NEIL = (
    "boss.ic@greensglobal.com", "mgr.ic@greensglobal.com", "emp.ic@greensglobal.com", "peer.ic@greensglobal.com",
    "hr.ic@greensglobal.com", "farhr.ic@greensglobal.com", "con.ic@greensglobal.com", "neil.ic@greensglobal.com")
FACTS = "Maria arrived at 8:47 AM for an 8:00 AM shift; the gate log shows her entry at 8:45 AM. No call ahead."


def U(email, level=1):
    return {"email": email, "role": "employee", "level": level}


class _Req:
    headers = {}
    client = None


def today():
    db = database.SessionLocal()
    try:
        return hi.today_for(db, CO)
    finally:
        db.close()


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        auth._role_cache.clear()
        self.db = database.SessionLocal()
        for m in (models.HrIncident, models.HrIncidentItem, models.HrIncidentEvidence, models.HrIncidentReview,
                  models.HrCorrectiveNotice, models.HrIncidentEvent, models.HrSignParty, models.HrSignRequest,
                  models.HrSignConsent, models.HrSignDocument, models.HrSignSeal, models.HrSignOtpChallenge,
                  models.NexusEmployee, models.HrEntity, models.NexusNotification, models.NexusRole):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=CO, name="Greens Storage", hr_contact_email=HR))
        self.db.add(models.HrEntity(id=CO2, name="Other Co", hr_contact_email=FARHR))
        self.db.add(models.NexusRole(email=NEIL, role="owner"))
        for email, first, mgr, co, kind in (
                (BOSS, "Bea", "", CO, "full_time"), (MGR, "Max", BOSS, CO, "full_time"),
                (EMP, "Maria", MGR, CO, "full_time"), (PEER, "Pat", MGR, CO, "full_time"),
                (HR, "Hana", BOSS, CO, "full_time"), (CON, "Cal", MGR, CO, "contractor"),
                (FARHR, "Fay", "", CO2, "full_time"), (NEIL, "Neil", "", CO, "full_time")):
            self.db.add(models.NexusEmployee(id=f"id-{first}", work_email=email, first_name=first, last_name="Test",
                                             company=co, manager_email=mgr, status="active", employment_type=kind,
                                             job_title="Site Manager", location="GS Temecula"))
        self.db.commit()
        esign._ensure_document_classes(self.db)
        self.codes = {}
        self._patched = [(esign.sign_otp, "_send_email", esign.sign_otp._send_email),
                         (esign, "_send_sign_email", esign._send_sign_email),
                         (esign, "_send_sealed_email", esign._send_sealed_email),
                         (esign, "_egnyte_push", esign._egnyte_push)]
        esign.sign_otp._send_email = lambda to, code, title, sender: self.codes.__setitem__(to, code) or ""
        esign._send_sign_email = lambda *a, **k: (True, "")
        esign._send_sealed_email = lambda *a, **k: (True, "")
        esign._egnyte_push = lambda *a, **k: (False, "")

    def tearDown(self):
        for obj, name, real in self._patched:
            setattr(obj, name, real)
        self.db.close()

    # helpers
    def refused(self, fn, code=404):
        with self.assertRaises(HTTPException) as e:
            fn()
        self.assertEqual(e.exception.status_code, code, e.exception.detail)
        return e.exception

    def draft(self, who=MGR, emp="id-Maria", items=None, **kw):
        body = {"employeeId": emp, "incidentDate": kw.pop("incidentDate", today()),
                "items": items or [{"code": "late_arrival", "details": {"minutes_late": 47, "notice": "No notice"}}],
                "facts": FACTS, "employeeAsked": True, "discussedDate": today(),
                "employeeReason": "Traffic on the 15.", "screenAnswer": "no", "level": "coaching",
                "expectations": "Be at the counter, ready to work, at your shift start.", **kw}
        return api.create(api.DraftIn(**body), U(who), self.db)

    def continued(self, who=MGR, **kw):
        d = self.draft(who=who, **kw)
        return api.submit(d["id"], U(who), self.db)

    def get(self, iid, who, level=1):
        return api.get_case(iid, U(who, level), self.db)

    def bells(self, who):
        return [n.title for n in self.db.query(models.NexusNotification).filter_by(recipient=who).all()]

    def reviewed(self, iid, **kw):
        return api.save_review(iid, api.ReviewIn(noneConfirmed=True, **kw), U(HR), self.db)

    def issued(self, level="coaching", mode="paper", **kw):
        c = self.continued(level=level, **kw)
        return api.issue(c["id"], api.IssueIn(mode=mode), _Req(), U(MGR), self.db)

    def sign(self, party):
        c = self.client
        self.assertEqual(c.post(f"/esign/public/{party.token}/consent", json={"agreed": True}).status_code, 200)
        self.assertEqual(c.post(f"/esign/public/{party.token}/otp/request", json={"channel": "email"}).status_code, 200)
        r = c.post(f"/esign/public/{party.token}/otp/verify", json={"code": self.codes[party.email]})
        self.assertEqual(r.status_code, 200, r.text)
        r = c.post(f"/esign/public/{party.token}/sign", json={
            "consent": True, "signature_kind": "typed", "signature_data": party.name,
            "format_demonstrated": "pdf_rendered_in_session", "pages_viewed": 9, "pages_total": 9})
        self.assertEqual(r.status_code, 200, r.text)


class CatalogTests(unittest.TestCase):
    def test_every_item_is_well_formed_and_the_screens_can_read_it(self):
        codes = [i["code"] for i in cat.ITEMS]
        self.assertEqual(len(codes), len(set(codes)))
        for it in cat.ITEMS:
            self.assertIn(it["category"], cat.CATEGORY, it["code"])
            for f in it["fields"]:
                self.assertIn(f["type"], ("number", "choice", "text", "yesno", "money"))
                if f["type"] == "choice":
                    self.assertGreaterEqual(len(f["options"]), 2)
        out = cat.public()
        json.dumps(out)
        self.assertEqual({c["key"] for c in out["categories"]}, set(cat.CATEGORY))
        self.assertNotIn("termination", cat.NOTICE_LEVELS)
        self.assertEqual(set(cat.NEEDS_APPROVAL), {"suspension", "termination"})
        # Neil, 12/07/2026: a Final Written Warning goes to HR first.
        self.assertEqual(set(cat.HR_FIRST_LEVELS), {"final", "suspension", "termination"})

    def test_every_category_ends_in_an_other_that_must_be_described(self):
        for key in cat.CATEGORY:
            others = [i for i in cat.ITEMS if i["code"] == f"{key}_other"]
            self.assertEqual(len(others), 1, key)
            self.assertTrue([f for f in others[0]["fields"] if f["key"] == "description" and f["required"]], key)
            self.assertEqual([i["code"] for i in cat.ITEMS if i["category"] == key][-1], f"{key}_other")
        # What always goes to HR first in a category still does when it is an "Other".
        self.assertTrue(cat.ITEM["honesty_other"]["hold"] and cat.ITEM["fitness_other"]["hold"])
        self.assertEqual(cat.item_words("cash_other", {"description": "Safe left open."}),
                         "Other Cash Issue (Safe left open)")
        self.assertEqual(cat.item_words("dress_other", {}), "Other Dress Issue")

    def test_label_words_are_found_whole(self):
        self.assertEqual(cat.labels_in("She has a bad attitude and is always late"), ["attitude", "always"])
        self.assertEqual(cat.labels_in("Arrived at 8:47 AM; attitudes aside"), [])


class ManagerTests(Case):
    def test_who_can_be_reported_and_never_yourself(self):
        cal = self.db.get(models.NexusEmployee, "id-Cal")
        self.assertEqual(self.draft(emp="id-Cal")["status"], "draft")            # a contractor
        cal.identity_type = "guest"
        self.db.commit()
        self.assertIn("guests", self.refused(lambda: self.draft(emp="id-Cal"), 409).detail)
        self.assertNotIn(CON, {p["email"] for p in api.people(U(MGR), self.db)})
        cal.identity_type = "internal"
        self.db.commit()
        self.refused(lambda: self.draft(who=EMP, emp="id-Maria"), 403)           # yourself
        self.refused(lambda: self.draft(who=PEER), 403)                          # a coworker
        self.refused(lambda: self.draft(who=FARHR), 403)                         # HR for another company
        self.assertEqual(self.draft(who=HR)["status"], "draft")                  # HR for the company
        self.assertEqual(self.draft(who=BOSS)["status"], "draft")                # the line above the manager
        people = {p["email"]: p for p in api.people(U(MGR), self.db)}
        self.assertIn(EMP, people)
        self.assertEqual((people[CON]["blocked"], people[CON]["contractor"], people[EMP]["contractor"]),
                         ("", True, False))
        self.assertNotIn(MGR, people)

    def test_a_draft_is_the_writers_alone(self):
        d = self.draft()
        self.refused(lambda: self.get(d["id"], HR))
        self.refused(lambda: self.get(d["id"], BOSS))
        self.assertEqual([r["id"] for r in api.list_cases("", U(HR), self.db)["rows"]], [])

    def test_continue_checks_the_report_and_the_level(self):
        d = self.draft(facts="Late again.", employeeAsked=False, screenAnswer="", level="", expectations="")
        e = self.refused(lambda: api.submit(d["id"], U(MGR), self.db), 422)
        problems = " ".join(e.detail["problems"])
        self.assertIn("at least 40", problems)
        self.assertIn("their side", problems)
        # Conduct needs evidence.
        d2 = self.draft(items=[{"code": "rude_customer", "details": {}}])
        e = self.refused(lambda: api.submit(d2["id"], U(MGR), self.db), 422)
        self.assertIn("evidence", " ".join(e.detail["problems"]))
        api.save(d2["id"], api.DraftIn(evidence=[api.EvidenceIn(kind="witness", witness="Pat Test",
                                                                 note="Heard it from the counter")]),
                 U(MGR), self.db)
        self.assertEqual(api.submit(d2["id"], U(MGR), self.db)["status"], "decided")
        # The level and what is expected.
        d3 = self.draft(level="", expectations="")
        e = self.refused(lambda: api.submit(d3["id"], U(MGR), self.db), 422)
        self.assertIn("Pick the level", e.detail["message"])
        d4 = self.draft(level="written")
        e = self.refused(lambda: api.submit(d4["id"], U(MGR), self.db), 422)
        self.assertIn("Documented Coaching", e.detail["message"])               # the suggestion
        api.save(d4["id"], api.DraftIn(levelReason="Third late arrival this month after two talks"), U(MGR), self.db)
        self.assertEqual(api.submit(d4["id"], U(MGR), self.db)["status"], "decided")
        # A label word is a warning, not a stop.
        out = self.continued(facts=FACTS + " She always has an attitude.")
        self.assertTrue(out["result"]["warnings"])

    def test_every_problem_names_the_field_it_is_fixed_in(self):
        # 12/09/2026: "highlight what is missing so nobody hunts for it".
        d = self.draft(items=[{"code": "late_arrival", "details": {}}], facts="Late again.", employeeAsked=False,
                       screenAnswer="", level="", expectations="")
        e = self.refused(lambda: api.submit(d["id"], U(MGR), self.db), 422)
        fields = {f["field"]: f["message"] for f in e.detail["fields"]}
        self.assertEqual(set(fields), {"details:0", "facts", "employeeAsked", "level"})
        self.assertIn("Minutes late", fields["details:0"])
        self.assertEqual([f["message"] for f in e.detail["fields"]], e.detail["problems"])    # same words, same order
        d2 = self.draft(level="written", expectations="", employeeAsked=True, discussedDate="", screenAnswer="")
        e = self.refused(lambda: api.submit(d2["id"], U(MGR), self.db), 422)
        self.assertEqual({f["field"] for f in e.detail["fields"]},
                         {"discussedDate", "screenAnswer", "levelReason", "expectations"})

    def test_the_manager_hears_of_a_signature_when_hr_filed_and_delivered_it(self):
        # 12/09/2026: HR AND the manager are told when it is signed. Before
        # this, a report HR wrote and delivered told the manager nothing.
        c = self.continued(who=HR)
        api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(HR), self.db)
        api.record_result(c["id"], api.ResultIn(result="signed"), U(HR), self.db)
        self.assertIn("Corrective Action Signed", self.bells(MGR))
        self.assertNotIn("Corrective Action Signed", self.bells(EMP))             # never the employee
        self.assertNotIn("Corrective Action Signed", self.bells(HR))              # nor whoever just recorded it
        # A refusal reaches the manager too.
        c2 = self.continued(who=HR, emp="id-Pat")
        api.issue(c2["id"], api.IssueIn(mode="paper"), _Req(), U(HR), self.db)
        api.record_result(c2["id"], api.ResultIn(result="refused", witness="Bea Test"), U(HR), self.db)
        self.assertIn("Corrective Action Not Signed", self.bells(MGR))

    def test_the_manager_issues_and_hr_gets_a_copy(self):
        c = self.continued()
        self.assertEqual((c["status"], c["state"]["text"]), ("decided", "Documented Coaching - Ready to Issue"))
        self.assertEqual(self.bells(HR), [])                                     # nothing waits on HR
        self.assertTrue(c["can"]["issue"])
        self.assertEqual(c["notice"]["expectations"], "Be at the counter, ready to work, at your shift start.")
        # The manager may still change the notice, or take it back to a draft.
        api.save_notice(c["id"], api.NoticeIn(summary="On 12/04 she arrived at 8:47 AM."), U(MGR), self.db)
        back = api.reopen(c["id"], U(MGR), self.db)
        self.assertEqual(back["status"], "draft")
        api.submit(c["id"], U(MGR), self.db)
        out = api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)
        self.assertEqual(out["status"], "issued")
        self.assertEqual(self.bells(HR), ["Corrective Action Issued"])
        hrs = self.get(c["id"], HR)
        self.assertTrue(hrs["can"]["hrNote"])
        self.assertTrue(hrs["can"]["void"])
        api.save_review(c["id"], api.ReviewIn(notes="SECRET-HR-NOTE: talked with Max"), U(HR), self.db)
        self.assertNotIn("SECRET-HR-NOTE", json.dumps(self.get(c["id"], MGR)))
        self.refused(lambda: api.save_review(c["id"], api.ReviewIn(noneConfirmed=True), U(HR), self.db), 409)
        self.refused(lambda: self.get(c["id"], EMP))                             # never the employee
        self.refused(lambda: self.get(c["id"], PEER))
        self.assertEqual(self.get(c["id"], BOSS)["caseNo"], c["caseNo"])         # the line sees it

    def test_today_in_india_is_not_the_future(self):
        ahead = hi.latest_today()
        self.assertEqual(self.continued(incidentDate=ahead, discussedDate=ahead)["status"], "decided")
        d = self.draft(incidentDate=(date.fromisoformat(ahead) + timedelta(days=1)).isoformat())
        self.assertIn("future", self.refused(lambda: api.submit(d["id"], U(MGR), self.db), 422).detail["message"])

    def test_late_is_marked(self):
        old = (date.fromisoformat(today()) - timedelta(days=10)).isoformat()
        c = self.continued(incidentDate=old, discoveredDate=old)
        self.assertTrue(c["late"])

    def test_sent_home_is_not_an_incident(self):
        c = self.continued(items=[{"code": "left_early", "details": {"minutes_early": 120,
                                                                      "approval": cat.SENT_HOME}}])
        self.assertEqual((c["status"], c["outcome"]), ("closed", "not_incident"))


class HrFirstTests(Case):
    def test_the_exceptions_go_to_hr_first(self):
        c = self.continued(items=[{"code": "harassment", "details": {"names": "Pat Test"}}], employeeAsked=False,
                           level="", evidence=[{"kind": "observation", "note": "Comments about her appearance"}])
        self.assertEqual((c["status"], c["state"]["text"]), ("hold", "With HR First"))
        self.assertIn("Do not discuss discipline", c["holdMessage"])
        self.assertNotIn("hr", c)
        self.assertEqual(self.bells(HR), ["Corrective Action - HR First"])
        for kw in ({"screenAnswer": "yes"},
                   {"items": [{"code": "ncns", "details": {"days": 3, "attempts": "9 AM and 1 PM",
                                                            "emergency_called": "yes"}}]},
                   {"items": [{"code": "sick_callins", "details": {"count_month": 3}}]},
                   {"level": "final", "levelReason": "After two written warnings"},
                   {"level": "suspension", "levelReason": "Repeated after a final warning"}):
            self.assertEqual(self.continued(**kw)["status"], "hold", kw)
        one_day = self.continued(items=[{"code": "ncns", "details": {"days": 1, "attempts": "9 AM",
                                                                      "emergency_called": "no"}}])
        self.assertEqual(one_day["status"], "decided")

    def test_hr_checks_then_hands_it_back_to_issue(self):
        c = self.continued(level="final", levelReason="Third time after a written warning")
        api.save_review(c["id"], api.ReviewIn(protected=["medical"], notes="Doctor's note on file"), U(HR), self.db)
        self.refused(lambda: api.save_review(c["id"], api.ReviewIn(noneConfirmed=True), U(MGR), self.db), 403)
        self.assertNotIn("Doctor", json.dumps(self.get(c["id"], MGR)))
        e = self.refused(lambda: api.decide(c["id"], api.DecideIn(decision="final", overrideReason="x" * 6),
                                            U(HR), self.db), 422)
        self.assertIn("protected reason", e.detail)
        api.save_review(c["id"], api.ReviewIn(protected=[], noneConfirmed=True), U(HR), self.db)
        out = api.decide(c["id"], api.DecideIn(decision="final", overrideReason="Third time after a written warning"),
                         U(HR), self.db)
        self.assertEqual(out["status"], "decided")
        self.assertIn("Corrective Action Ready to Issue", self.bells(MGR))
        self.assertFalse(self.get(c["id"], MGR)["can"]["reopen"])                # HR decided it
        out = api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)
        self.assertEqual(out["notice"]["levelLabel"], "Final Written Warning")

    def test_a_protected_reason_closes_it_with_no_action(self):
        c = self.continued(screenAnswer="yes")
        api.save_review(c["id"], api.ReviewIn(protected=["medical"]), U(HR), self.db)
        out = api.decide(c["id"], api.DecideIn(decision="no_action"), U(HR), self.db)
        self.assertEqual((out["status"], out["outcome"]), ("closed", "no_action"))
        self.assertFalse(self.db.get(models.HrIncidentReview, c["id"]).counts)

    def test_sick_time_inside_the_balance_never_counts(self):
        c = self.continued(items=[{"code": "sick_callins", "details": {"count_month": 3}}])
        self.reviewed(c["id"])
        e = self.refused(lambda: api.decide(c["id"], api.DecideIn(decision="coaching"), U(HR), self.db), 422)
        self.assertIn("protected paid sick balance", e.detail)
        self.reviewed(c["id"], sickBeyond="yes")
        self.assertEqual(api.decide(c["id"], api.DecideIn(decision="coaching"), U(HR), self.db)["status"], "decided")

    def test_send_back_to_the_manager(self):
        c = self.continued(screenAnswer="yes")
        api.send_back(c["id"], api.NoteIn(note="Add the gate log time"), U(HR), self.db)
        self.assertIn("Incident Report Sent Back", self.bells(MGR))
        self.assertEqual(self.get(c["id"], MGR)["status"], "draft")

    def test_a_suspension_waits_on_a_super_administrator(self):
        c = self.continued(level="suspension", levelReason="Repeated after a final warning")
        self.reviewed(c["id"])
        c = api.decide(c["id"], api.DecideIn(decision="suspension", overrideReason="Repeated after a final warning"),
                       U(HR), self.db)
        self.assertEqual(c["state"]["text"], "Suspension - Waiting on Approval")
        self.assertIn("Corrective Action to Approve", self.bells(NEIL))
        self.refused(lambda: api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db), 409)
        self.refused(lambda: api.approve(c["id"], api.ApproveIn(ok=True), U(HR, 4), self.db), 403)
        api.approve(c["id"], api.ApproveIn(ok=True), U(NEIL, 5), self.db)
        api.save_notice(c["id"], api.NoticeIn(suspensionFrom=today(), suspensionTo=today()), U(HR), self.db)
        self.assertEqual(api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)["status"], "issued")


class LadderTests(Case):
    def test_the_suggestion_climbs_the_ladder(self):
        first = self.issued("written", levelReason="Second time this month after a talk")
        api.record_result(first["id"], api.ResultIn(result="signed"), U(MGR), self.db)
        out = api.suggest("id-Maria", "attendance", today(), "", U(MGR), self.db)
        self.assertEqual(([p["level"] for p in out["priors"]], out["suggested"]), (["written"], "final"))
        self.refused(lambda: api.suggest("id-Maria", "attendance", today(), "", U(PEER), self.db))
        # The next step is a Final Written Warning, so it goes to HR first.
        self.assertEqual(self.continued(level="final")["status"], "hold")


class NoticeTests(Case):
    def words(self, iid, for_sign=False):
        import io
        from pypdf import PdfReader
        self.db.expire_all()
        inc = self.db.get(models.HrIncident, iid)
        pdf, _ = hi.notice_pdf(self.db, inc, hi.notice_of(self.db, iid), for_sign=for_sign)
        return " ".join(" ".join(p.extract_text() for p in PdfReader(io.BytesIO(pdf)).pages).split())

    def test_a_contractors_notice_is_a_notice_in_a_contractors_words(self):
        c = self.continued(emp="id-Cal")
        self.assertEqual(c["payNotes"], [])
        for for_sign in (False, True):
            text = self.words(c["id"], for_sign)
            self.assertIn("the end of the contract", text)
            self.assertIn("Contractor signature", text)
            for word in ("Corrective Action Notice", "Employee", "employee", "employment", "Personnel", "personnel"):
                self.assertNotIn(word, text)
        name = api.notice_pdf(c["id"], U(MGR), self.db).headers["content-disposition"]
        self.assertIn('filename="Notice ', name)
        out = api.issue(c["id"], api.IssueIn(mode="sign"), _Req(), U(MGR), self.db)
        parties = sorted(self.db.query(models.HrSignParty).filter_by(request_id=out["notice"]["signRequestId"]).all(),
                         key=lambda p: p.ordinal)
        self.assertEqual([p.email for p in parties], [CON, MGR])                 # the person first
        for p in parties:
            self.sign(p)
        self.db.expire_all()
        self.assertEqual(self.get(c["id"], HR)["status"], "acknowledged")

    def test_an_employees_notice_is_unchanged_and_an_other_prints_its_description(self):
        bad = self.draft(items=[{"code": "attendance_other", "details": {}}])
        self.assertIn("Description, in a few words", self.refused(lambda: api.submit(bad["id"], U(MGR), self.db), 422).detail["message"])
        c = self.continued(items=[{"code": "attendance_other", "details": {"description": "Swapped a shift alone"}}])
        text = self.words(c["id"])
        for part in ("Corrective Action Notice", "Employee signature", "termination of employment", "personnel file"):
            self.assertIn(part, text)
        self.assertEqual(text.count("Other Attendance Issue (Swapped a shift alone)"), 2)   # the type and what happened

    def test_paper_refusal_needs_a_witness_and_the_pdf_carries_nothing_of_hrs(self):
        c = self.continued(screenNote="")
        api.save_review(c["id"], api.ReviewIn(notes="SECRET-HR-NOTE"), U(HR), self.db)
        resp = api.notice_pdf(c["id"], U(MGR), self.db)
        self.assertTrue(resp.body.startswith(b"%PDF"))
        self.assertNotIn(b"SECRET", resp.body)
        self.refused(lambda: api.notice_pdf(c["id"], U(PEER), self.db))
        api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)
        self.assertEqual(self.get(c["id"], MGR)["state"]["text"], "Printed - Record the Signature")
        self.refused(lambda: api.record_result(c["id"], api.ResultIn(result="refused"), U(MGR), self.db), 422)
        out = api.record_result(c["id"], api.ResultIn(result="refused", witness="Bea Test"), U(MGR), self.db)
        self.assertEqual(out["status"], "refused")
        self.assertIn("Witness: Bea Test", out["state"]["text"])
        self.assertIn("Corrective Action Not Signed", self.bells(HR))

    def test_nexus_sign_employee_first_then_the_manager(self):
        out = self.issued("coaching", mode="sign")
        rid = out["notice"]["signRequestId"]
        req = self.db.get(models.HrSignRequest, rid)
        self.assertEqual((req.link_kind, req.link_id), ("corrective_action", out["id"]))
        parties = sorted(self.db.query(models.HrSignParty).filter_by(request_id=rid).all(), key=lambda p: p.ordinal)
        self.assertEqual([(p.email, p.ordinal) for p in parties], [(EMP, 1), (MGR, 2)])
        self.assertEqual(self.get(out["id"], MGR)["state"]["text"], "Waiting on Maria to Sign")
        esign._require_view(self.db, req, U(HR))
        self.refused(lambda: esign._require_view(self.db, req, U(PEER)))
        self.sign(parties[0])
        self.db.expire_all()
        self.assertEqual(self.get(out["id"], MGR)["state"]["text"], "Waiting on the Countersignature")
        self.sign(parties[1])
        self.db.expire_all()
        done = self.get(out["id"], HR)
        self.assertEqual(done["status"], "acknowledged")
        self.assertIn("Corrective Action Signed", self.bells(HR))

    def test_a_notice_out_for_signature_can_be_printed_instead(self):
        out = self.issued("coaching", mode="sign")
        rid = out["notice"]["signRequestId"]
        api.issue(out["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.HrSignRequest, rid).status, "voided")
        res = api.record_result(out["id"], api.ResultIn(result="signed", statement="I will leave earlier."),
                                U(MGR), self.db)
        self.assertEqual((res["status"], res["notice"]["statement"]), ("acknowledged", "I will leave earlier."))

    def test_follow_up_not_met_starts_the_next_write_up(self):
        out = self.issued()
        api.record_result(out["id"], api.ResultIn(result="signed"), U(MGR), self.db)
        self.refused(lambda: api.follow_up(out["id"], api.FollowUpIn(result="not_met", note="x"), U(MGR), self.db), 422)
        res = api.follow_up(out["id"], api.FollowUpIn(result="not_met", note="Late twice more this month"),
                            U(MGR), self.db)
        self.assertEqual((res["status"], res["outcome"]), ("closed", "not_met"))
        nxt = self.get(res["result"]["nextId"], MGR)
        self.assertEqual((nxt["status"], nxt["linkedFromId"], nxt["itemCode"]), ("draft", out["id"], "late_arrival"))

    def test_void_keeps_the_rows(self):
        c = self.continued()
        self.refused(lambda: api.void(c["id"], api.VoidIn(reason="x"), U(MGR), self.db), 403)
        api.void(c["id"], api.VoidIn(reason="Wrong employee picked"), U(HR), self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.HrIncident, c["id"]).status, "voided")
        self.assertEqual(self.db.query(models.HrIncidentItem).filter_by(incident_id=c["id"]).count(), 1)


class ApprovalsTests(Case):
    def test_rows_and_the_badge(self):
        held = self.continued(screenAnswer="yes")
        hr_rows = approvals_inbox.collect(self.db, U(HR))["rows"]
        self.assertEqual([(r["kind"], r["id"]) for r in hr_rows if r["kind"].startswith("hr_incident")],
                         [("hr_incident", held["id"])])
        c = self.continued()
        steps = lambda: [r["title"] for r in approvals_inbox.yours_to_do(self.db, U(MGR))["rows"]  # noqa: E731
                         if r["kind"] == "hr_incident_step"]
        self.assertEqual(steps(), ["Issue a Corrective Action - Late Arrival"])
        api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)
        self.assertEqual(steps(), ["Record the Signature - Late Arrival"])
        api.record_result(c["id"], api.ResultIn(result="signed"), U(MGR), self.db)
        n = self.db.query(models.HrCorrectiveNotice).filter_by(incident_id=c["id"]).one()
        n.follow_up_date = (date.fromisoformat(today()) - timedelta(days=1)).isoformat()
        self.db.commit()
        self.assertEqual(steps(), ["Follow-Up Due - Late Arrival"])

    def test_the_person_line(self):
        self.continued()
        emp = self.db.get(models.NexusEmployee, "id-Maria")
        self.assertEqual(hi.person_summary(self.db, U(HR), emp), {"count": 1, "open": 1})
        self.assertIsNone(hi.person_summary(self.db, U(PEER), emp))
        self.assertIsNone(hi.person_summary(self.db, U(EMP), emp))


if __name__ == "__main__":
    unittest.main()
