"""Corrective Action (Neil, 12/07/2026) - hr_incidents.py and
routers/hr_incidents.py end to end, on a throwaway database with the REAL
Nexus Sign engine (consent, one-time code, sealing).

  * R1 employees only (a contractor is refused with the reason); nobody
    reports on themselves; only HR and the manager line may report;
  * Submit checks the report (facts, the employee's side, evidence for
    conduct); R2 late; R3 holds (harassment, the screening answer, three
    days of no call / no show); R16 closes as Not an Incident;
  * HR's review never reaches anyone else; the protected-reason gate (R10);
    sick time inside the protected balance (R8); the suggestion and the
    written reason to override it (R11); a suspension waits on a Super
    Administrator (R12);
  * the notice: printed (Signed, or Refused with a witness) or sent in Nexus
    Sign - the employee signs FIRST, then the person delivering it; the PDF
    carries nothing of HR's review;
  * the follow-up: Not Met starts the next report, linked;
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
                "employeeReason": "Traffic on the 15.", "screenAnswer": "no", **kw}
        return api.create(api.DraftIn(**body), U(who), self.db)

    def submitted(self, **kw):
        d = self.draft(**kw)
        return api.submit(d["id"], U(kw.get("who", MGR)), self.db)

    def get(self, iid, who, level=1):
        return api.get_case(iid, U(who, level), self.db)

    def bells(self, who):
        return [n.title for n in self.db.query(models.NexusNotification).filter_by(recipient=who).all()]

    def reviewed(self, iid, **kw):
        return api.save_review(iid, api.ReviewIn(noneConfirmed=True, **kw), U(HR), self.db)

    def decided(self, level="coaching", **kw):
        c = self.submitted()
        self.reviewed(c["id"])
        return api.decide(c["id"], api.DecideIn(decision=level, **kw), U(HR), self.db)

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
        # Termination is never a notice; suspension and termination need approval.
        self.assertNotIn("termination", cat.NOTICE_LEVELS)
        self.assertEqual(set(cat.NEEDS_APPROVAL), {"suspension", "termination"})

    def test_label_words_are_found_whole(self):
        self.assertEqual(cat.labels_in("She has a bad attitude and is always late"), ["attitude", "always"])
        self.assertEqual(cat.labels_in("Arrived at 8:47 AM; attitudes aside"), [])


class ReportTests(Case):
    def test_employees_only_and_never_yourself(self):
        e = self.refused(lambda: self.draft(emp="id-Cal"), 409)
        self.assertIn("contract performance notice", e.detail)
        self.refused(lambda: self.draft(who=EMP, emp="id-Maria"), 403)           # yourself
        self.refused(lambda: self.draft(who=PEER), 403)                          # a coworker
        self.refused(lambda: self.draft(who=FARHR), 403)                         # HR for another company
        self.assertEqual(self.draft(who=HR)["status"], "draft")                  # HR for the company
        self.assertEqual(self.draft(who=BOSS)["status"], "draft")                # the line above the manager
        people = {p["email"]: p for p in api.people(U(MGR), self.db)}
        self.assertIn(EMP, people)
        self.assertIn("contract performance notice", people[CON]["blocked"])
        self.assertNotIn(MGR, people)

    def test_a_draft_is_the_reporters_alone(self):
        d = self.draft()
        self.refused(lambda: self.get(d["id"], HR))
        self.refused(lambda: self.get(d["id"], BOSS))
        self.assertEqual([r["id"] for r in api.list_cases("", U(HR), self.db)["rows"]], [])

    def test_submit_checks_the_report(self):
        d = self.draft(facts="Late again.", employeeAsked=False, screenAnswer="")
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
        self.assertEqual(api.submit(d2["id"], U(MGR), self.db)["status"], "submitted")
        # Required detail fields.
        d3 = self.draft(items=[{"code": "late_arrival", "details": {}}])
        e = self.refused(lambda: api.submit(d3["id"], U(MGR), self.db), 422)
        self.assertIn("Minutes late", e.detail["message"])
        # A label word is a warning, not a stop.
        d4 = self.draft(facts=FACTS + " She always has an attitude.")
        out = api.submit(d4["id"], U(MGR), self.db)
        self.assertTrue(out["result"]["warnings"])

    def test_submitted_goes_to_hr_and_late_is_marked(self):
        old = (date.fromisoformat(today()) - timedelta(days=10)).isoformat()
        c = self.submitted(incidentDate=old, discoveredDate=old)
        self.assertEqual(c["status"], "submitted")
        self.assertTrue(c["late"])
        self.assertEqual(self.bells(HR), ["Incident to Review"])
        self.assertEqual(c["state"]["text"], "With HR for Review - sent late")
        self.refused(lambda: self.get(c["id"], EMP))                            # never the employee
        self.refused(lambda: self.get(c["id"], PEER))
        self.assertEqual(self.get(c["id"], BOSS)["caseNo"], c["caseNo"])       # the line sees it

    def test_holds(self):
        c = self.submitted(items=[{"code": "harassment", "details": {"names": "Pat Test"}}], employeeAsked=False,
                           evidence=[{"kind": "observation", "note": "Comments about her appearance at the desk"}])
        self.assertEqual(c["status"], "hold")
        self.assertEqual(c["holdMessage"], "HR is handling this. Do not discuss discipline with the employee.")
        self.assertNotIn("hr", c)
        self.assertEqual(self.bells(HR), ["Incident On Hold - HR Now"])
        self.assertTrue(self.get(c["id"], HR)["hr"]["holdReasons"])
        c2 = self.submitted(screenAnswer="yes")
        self.assertEqual(c2["status"], "hold")
        c3 = self.submitted(items=[{"code": "ncns", "details": {"days": 3, "attempts": "Called 9 AM and 1 PM",
                                                                 "emergency_called": "yes"}}])
        self.assertEqual(c3["status"], "hold")
        c4 = self.submitted(items=[{"code": "ncns", "details": {"days": 1, "attempts": "Called 9 AM",
                                                                 "emergency_called": "no"}}])
        self.assertEqual(c4["status"], "submitted")

    def test_sent_home_is_not_an_incident(self):
        c = self.submitted(items=[{"code": "left_early", "details": {"minutes_early": 120,
                                                                      "approval": cat.SENT_HOME}}])
        self.assertEqual((c["status"], c["outcome"]), ("closed", "not_incident"))


class ReviewTests(Case):
    def test_hr_review_is_hrs_alone(self):
        c = self.submitted()
        api.save_review(c["id"], api.ReviewIn(protected=["medical"], notes="She had a doctor's note"), U(HR), self.db)
        self.refused(lambda: api.save_review(c["id"], api.ReviewIn(noneConfirmed=True), U(MGR), self.db), 403)
        mine = self.get(c["id"], MGR)
        self.assertNotIn("hr", mine)
        self.assertNotIn("doctor", json.dumps(mine))
        hrs = self.get(c["id"], HR)
        self.assertEqual(hrs["hr"]["review"]["protected"], ["medical"])
        # A protected reason: no discipline, but No Action closes it.
        e = self.refused(lambda: api.decide(c["id"], api.DecideIn(decision="coaching"), U(HR), self.db), 422)
        self.assertIn("protected reason", e.detail)
        out = api.decide(c["id"], api.DecideIn(decision="no_action"), U(HR), self.db)
        self.assertEqual((out["status"], out["outcome"]), ("closed", "no_action"))
        self.assertFalse(self.db.get(models.HrIncidentReview, c["id"]).counts)

    def test_the_check_comes_first(self):
        c = self.submitted()
        e = self.refused(lambda: api.decide(c["id"], api.DecideIn(decision="coaching"), U(HR), self.db), 422)
        self.assertIn("None of These", e.detail)

    def test_sick_time_inside_the_balance_never_counts(self):
        c = self.submitted(items=[{"code": "sick_callins", "details": {"count_month": 3}}])
        self.reviewed(c["id"])
        e = self.refused(lambda: api.decide(c["id"], api.DecideIn(decision="coaching"), U(HR), self.db), 422)
        self.assertIn("protected paid sick balance", e.detail)
        self.reviewed(c["id"], sickBeyond="yes")
        self.assertEqual(api.decide(c["id"], api.DecideIn(decision="coaching"), U(HR), self.db)["status"], "decided")

    def test_the_suggestion_climbs_the_ladder_and_an_override_needs_a_reason(self):
        first = self.decided("written", overrideReason="Second time this month after a talk")
        self.assertEqual(first["decision"]["level"], "written")
        api.issue(first["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)
        api.record_result(first["id"], api.ResultIn(result="signed"), U(MGR), self.db)
        c = self.submitted()
        self.reviewed(c["id"])
        hrs = self.get(c["id"], HR)
        self.assertEqual([p["level"] for p in hrs["hr"]["priors"]], ["written"])
        self.assertEqual(hrs["hr"]["suggested"], "final")
        e = self.refused(lambda: api.decide(c["id"], api.DecideIn(decision="verbal"), U(HR), self.db), 422)
        self.assertIn("Final Written Warning", e.detail)
        self.assertEqual(api.decide(c["id"], api.DecideIn(decision="final"), U(HR), self.db)["status"], "decided")

    def test_send_back_and_hold(self):
        c = self.submitted()
        api.send_back(c["id"], api.NoteIn(note="Add the gate log time"), U(HR), self.db)
        self.assertIn("Incident Report Sent Back", self.bells(MGR))
        self.assertEqual(self.get(c["id"], MGR)["status"], "draft")
        api.submit(c["id"], U(MGR), self.db)
        api.put_on_hold(c["id"], api.NoteIn(note="Checking the video"), U(HR), self.db)
        self.reviewed(c["id"])
        e = self.refused(lambda: api.decide(c["id"], api.DecideIn(decision="coaching"), U(HR), self.db), 422)
        self.assertIn("Release the hold", e.detail)
        api.release(c["id"], api.NoteIn(note="Video confirms the time"), U(HR), self.db)
        self.assertEqual(api.decide(c["id"], api.DecideIn(decision="coaching"), U(HR), self.db)["status"], "decided")
        # HR-only steps are not in the manager's trail.
        self.assertNotIn("Checking the video", json.dumps(self.get(c["id"], MGR)["trail"]))

    def test_a_suspension_waits_on_a_super_administrator(self):
        c = self.decided("suspension", overrideReason="Repeated after a final warning elsewhere")
        self.assertEqual(c["state"]["text"], "Suspension - Waiting on Approval")
        self.assertIn("Corrective Action to Approve", self.bells(NEIL))
        self.refused(lambda: api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db), 409)
        self.refused(lambda: api.approve(c["id"], api.ApproveIn(ok=True), U(HR, 4), self.db), 403)
        api.approve(c["id"], api.ApproveIn(ok=True), U(NEIL, 5), self.db)
        api.save_notice(c["id"], api.NoticeIn(suspensionFrom=today(), suspensionTo=today()), U(HR), self.db)
        self.assertEqual(api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)["status"], "issued")


class NoticeTests(Case):
    def test_paper_refusal_needs_a_witness_and_the_pdf_carries_nothing_of_hrs(self):
        c = self.submitted()
        api.save_review(c["id"], api.ReviewIn(noneConfirmed=True, notes="SECRET-HR-NOTE"), U(HR), self.db)
        c = api.decide(c["id"], api.DecideIn(decision="coaching", rationale="SECRET-RATIONALE"), U(HR), self.db)
        self.assertEqual(c["notice"]["level"], "coaching")
        self.assertTrue(c["notice"]["expectations"])
        self.assertIn("Corrective Action Ready to Issue", self.bells(MGR))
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

    def test_nexus_sign_employee_first_then_the_issuer(self):
        c = self.decided("verbal", overrideReason="Called out twice before without notice")
        out = api.issue(c["id"], api.IssueIn(mode="sign"), _Req(), U(MGR), self.db)
        self.assertEqual(out["status"], "issued")
        rid = out["notice"]["signRequestId"]
        req = self.db.get(models.HrSignRequest, rid)
        self.assertEqual((req.link_kind, req.link_id), ("corrective_action", c["id"]))
        parties = sorted(self.db.query(models.HrSignParty).filter_by(request_id=rid).all(), key=lambda p: p.ordinal)
        self.assertEqual([(p.email, p.ordinal) for p in parties], [(EMP, 1), (MGR, 2)])
        self.assertEqual(self.get(c["id"], MGR)["state"]["text"], "Waiting on Maria to Sign")
        # The envelope opens for the case's people, never a coworker.
        esign._require_view(self.db, req, U(HR))
        self.refused(lambda: esign._require_view(self.db, req, U(PEER)))
        self.sign(parties[0])
        self.db.expire_all()
        self.assertEqual(self.get(c["id"], MGR)["state"]["text"], "Waiting on the Countersignature")
        self.sign(parties[1])
        self.db.expire_all()
        done = self.get(c["id"], HR)
        self.assertEqual(done["status"], "acknowledged")
        self.assertIn("Corrective Action Signed", self.bells(HR))

    def test_a_notice_out_for_signature_can_be_printed_instead(self):
        c = self.decided("coaching")
        out = api.issue(c["id"], api.IssueIn(mode="sign"), _Req(), U(MGR), self.db)
        rid = out["notice"]["signRequestId"]
        api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.HrSignRequest, rid).status, "voided")
        out = api.record_result(c["id"], api.ResultIn(result="signed", statement="I will leave earlier."),
                                U(MGR), self.db)
        self.assertEqual(out["status"], "acknowledged")
        self.assertEqual(out["notice"]["statement"], "I will leave earlier.")

    def test_follow_up_not_met_starts_the_next_report(self):
        c = self.decided("coaching")
        api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)
        api.record_result(c["id"], api.ResultIn(result="signed"), U(MGR), self.db)
        self.refused(lambda: api.follow_up(c["id"], api.FollowUpIn(result="not_met", note="x"), U(MGR), self.db), 422)
        out = api.follow_up(c["id"], api.FollowUpIn(result="not_met", note="Late twice more this month"),
                            U(MGR), self.db)
        self.assertEqual((out["status"], out["outcome"]), ("closed", "not_met"))
        nxt = self.get(out["result"]["nextId"], MGR)
        self.assertEqual((nxt["status"], nxt["linkedFromId"], nxt["itemCode"]), ("draft", c["id"], "late_arrival"))

    def test_void_keeps_the_rows(self):
        c = self.decided("coaching")
        self.refused(lambda: api.void(c["id"], api.VoidIn(reason="x"), U(MGR), self.db), 403)
        api.void(c["id"], api.VoidIn(reason="Wrong employee picked"), U(HR), self.db)
        self.db.expire_all()
        inc = self.db.get(models.HrIncident, c["id"])
        self.assertEqual(inc.status, "voided")
        self.assertEqual(self.db.query(models.HrIncidentItem).filter_by(incident_id=c["id"]).count(), 1)


class ApprovalsTests(Case):
    def test_rows_and_the_badge(self):
        c = self.submitted()
        hr_rows = approvals_inbox.collect(self.db, U(HR))["rows"]
        self.assertEqual([(r["kind"], r["id"]) for r in hr_rows if r["kind"].startswith("hr_incident")],
                         [("hr_incident", c["id"])])
        self.reviewed(c["id"])
        api.decide(c["id"], api.DecideIn(decision="coaching"), U(HR), self.db)
        api.issue(c["id"], api.IssueIn(mode="paper"), _Req(), U(MGR), self.db)
        rows = approvals_inbox.yours_to_do(self.db, U(MGR))["rows"]
        self.assertEqual([r["title"] for r in rows if r["kind"] == "hr_incident_step"],
                         ["Record the Signature - Late Arrival"])
        api.record_result(c["id"], api.ResultIn(result="signed"), U(MGR), self.db)
        n = self.db.query(models.HrCorrectiveNotice).filter_by(incident_id=c["id"]).one()
        n.follow_up_date = (date.fromisoformat(today()) - timedelta(days=1)).isoformat()
        self.db.commit()
        rows = approvals_inbox.yours_to_do(self.db, U(MGR))["rows"]
        self.assertEqual([r["title"] for r in rows if r["kind"] == "hr_incident_step"],
                         ["Follow-Up Due - Late Arrival"])

    def test_the_person_line(self):
        self.submitted()
        emp = self.db.get(models.NexusEmployee, "id-Maria")
        self.assertEqual(hi.person_summary(self.db, U(HR), emp), {"count": 1, "open": 1})
        self.assertIsNone(hi.person_summary(self.db, U(PEER), emp))
        self.assertIsNone(hi.person_summary(self.db, U(EMP), emp))


if __name__ == "__main__":
    unittest.main()

