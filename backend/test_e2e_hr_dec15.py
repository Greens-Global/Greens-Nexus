"""End to end, Neil's 12/15/2026 HR asks, through the real API and the REAL
Nexus Sign engine (consent, one-time code, sealing) on a throwaway database:

  - nine sample hires: Mark Hired By Hand from every open stage (Decision to
    Hired - "an offer made outside Nexus"), US and India, plus the refusals;
  - one letter for every change: the starter Promotion Letter set as the
    company's promotion packet, then a promotion (ASM 1 to ASM 2 with the new
    job description), a pay cut on the same role (half time), a raise, and a
    role change - each generated, read back as a PDF, verified, signed by the
    employee then HR for the company, and applied.

Run ONE file per process:  python -m pytest test_e2e_hr_dec15.py -q
"""
import io
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402
from pypdf import PdfReader  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import documents as docs  # noqa: E402
from routers import esign  # noqa: E402

D = "@greensglobal.com"
CO, CO_IN = "co-ops", "co-india"
HR = "charmi.hr" + D            # the HR contact: verifies, People + Pay & Benefits
PLAIN = "pat.people" + D        # People editor WITHOUT Pay & Benefits
MGR = "max.mgr" + D
AMANDA, PRIYA, BOB = "amanda" + D, "priya" + D, "bob" + D


class Dec15Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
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
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        db = self.db = database.SessionLocal()
        for m in (models.HrLifeEvent, models.HrPacketSetting, models.DocTemplate, models.DocTemplateVersion,
                  models.Document, models.DocumentVersion, models.HrSignParty, models.HrSignRequest,
                  models.HrSignConsent, models.HrSignDocument, models.HrSignSeal, models.HrSignOtpChallenge,
                  models.HrSignEvent, models.HrCandidate, models.HrStageEvent, models.HrInterview,
                  models.NexusEmployee, models.HrEntity, models.NexusNotification, models.NexusRole,
                  models.NexusGroup, models.NexusGroupMember, models.HrChecklist, models.HrChecklistItem,
                  models.DocLetterhead):
            db.query(m).delete()
        db.add(models.HrEntity(id=CO, name="Greens Ops", legal_name="Greens Ops, LLC", hr_contact_email=HR))
        db.add(models.HrEntity(id=CO_IN, name="Greens India", legal_name="Greens India Pvt Ltd", hr_contact_email=HR))
        people = ((HR, "Charmi", "Shah", "HR Lead", None), (PLAIN, "Pat", "People", "Coordinator", None),
                  (MGR, "Max", "Mgr", "District Manager", None),
                  (AMANDA, "Amanda", "Ray", "ASM 1", {"base": 20, "payBasis": "hourly", "currency": "USD"}),
                  (PRIYA, "Priya", "Nair", "ASM 1", {"base": 40, "payBasis": "hourly", "currency": "USD"}),
                  (BOB, "Bob", "Lane", "ASM 1", {"base": 22, "payBasis": "hourly", "currency": "USD"}))
        for i, (email, first, last, title, pay) in enumerate(people):
            db.add(models.NexusEmployee(id=f"e-{first.lower()}", work_email=email, first_name=first, last_name=last,
                                        company=CO, status="active", job_title=title, employee_code=f"GG-10{i}",
                                        manager_email=MGR if pay else "", compensation=pay or {}))
        db.add(models.NexusGroup(id="g-comp", name="People + Pay", allowed_modules="hr:editor,hr_comp:viewer"))
        db.add(models.NexusGroup(id="g-hr", name="People", allowed_modules="hr:editor"))
        db.add(models.NexusGroupMember(group_id="g-comp", email=HR))
        db.add(models.NexusGroupMember(group_id="g-hr", email=PLAIN))
        db.add(models.NexusGroup(id="jr-asm1", name="ASM 1", department="Operations", is_job_role=1,
                                 tier="employee", company_id=CO))
        db.add(models.NexusGroup(id="jr-asm2", name="ASM 2", department="Operations", is_job_role=1,
                                 tier="employee", company_id=CO,
                                 job_description="Opens and closes the store.\nTrains new ASM 1s."))
        for em in (AMANDA, PRIYA, BOB):
            db.add(models.NexusGroupMember(group_id="jr-asm1", email=em))
        db.commit()
        # The starter Promotion Letter, picked as the company's promotion packet.
        docs.seed_starter_templates(user={"email": HR, "level": 5}, db=db)
        tpl = db.query(models.DocTemplate).filter_by(name="Promotion Letter").one()
        db.add(models.HrPacketSetting(
            id="s-promo", entity_id=CO, event="promotion", worker_type="any", engine="documents", template_id="",
            name="Promotion Letter", doc_template_ids=[tpl.id], subject_role="employee",
            flow=[{"key": "employee", "role": "employee", "action": "sign"},
                  {"key": "company", "role": "hr", "action": "sign"}],
            verify_role="hr"))
        db.commit()
        esign._ensure_document_classes(db)
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        self._as(HR)
        self.codes = {}
        self._patched = [(esign.sign_otp, "_send_email", esign.sign_otp._send_email),
                         (esign, "_send_sign_email", esign._send_sign_email),
                         (esign, "_send_sealed_email", esign._send_sealed_email),
                         (esign, "_storage_configured", esign._storage_configured)]
        esign.sign_otp._send_email = lambda to, code, title, sender: self.codes.__setitem__(to, code) or ""
        esign._send_sign_email = lambda party, req, sender, custom=None: (True, "")
        esign._send_sealed_email = lambda *a, **k: (True, "")
        esign._storage_configured = lambda: False

    def tearDown(self):
        for obj, name, real in self._patched:
            setattr(obj, name, real)
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)
        self.db.close()

    def _as(self, who):
        os.environ["NEXUS_DEV_EMAIL"] = who
        cache.module_grants.invalidate()
        auth._role_cache.clear()

    def _emp(self, email):
        self.db.expire_all()
        return self.db.query(models.NexusEmployee).filter_by(work_email=email).first()


class HireByHandJourney(Dec15Case):
    """Nine sample hires (Neil: "8, 9 sample of hires ... until there is no issue")."""

    def _candidate(self, n, stage, company=CO):
        r = self.client.post("/hr/candidates", json={
            "first_name": f"Sample{n}", "last_name": "Hire", "email": f"sample{n}@gmail.com",
            "phone": f"555-01{n:02d}", "company": company, "role_id": "jr-asm1" if company == CO else "",
            "role_title": "" if company == CO else "Analyst", "department": "" if company == CO else "Finance"})
        self.assertEqual(r.status_code, 200, r.text)
        cid = r.json()["id"]
        self.db.query(models.HrCandidate).filter_by(id=cid).update({"stage": stage})
        self.db.commit()
        return cid

    def _hire(self, cid, note="Offer signed on paper"):
        return self.client.patch(f"/hr/candidates/{cid}", json={"stage": "hired", "stage_note": note})

    def test_nine_hires_from_every_open_stage_and_the_refusals(self):
        plan = [(1, "applied", CO), (2, "screening", CO), (3, "interview", CO), (4, "decision", CO),
                (5, "decision", CO_IN), (6, "decision", CO), (7, "offer", CO)]
        for n, stage, company in plan:
            cid = self._candidate(n, stage, company)
            if stage == "interview":
                self.db.add(models.HrInterview(id=f"iv-{n}", candidate_id=cid, at="2030-01-05T17:00:00Z",
                                               status="scheduled"))
                self.db.commit()
            r = self._hire(cid)
            self.assertEqual(r.status_code, 200, f"{stage}: {r.text}")
            self.assertEqual(r.json()["stage"], "hired")
            emp = self.db.query(models.NexusEmployee).filter_by(id=r.json()["employeeId"]).first()
            self.assertIsNotNone(emp, stage)
            self.assertEqual((emp.status, emp.company), ("onboarding", company), stage)
        self.db.expire_all()
        self.assertEqual(self.db.query(models.HrInterview).filter_by(id="iv-3").one().status, "canceled")
        # 8: no reason - refused, still at Decision.
        cid8 = self._candidate(8, "decision")
        r = self._hire(cid8, note="  ")
        self.assertEqual(r.status_code, 400)
        self.assertIn("why", r.json()["detail"])
        # 9: rejected - reopened first, never straight to Hired.
        cid9 = self._candidate(9, "rejected")
        self.assertEqual(self._hire(cid9).status_code, 409)
        self.assertEqual(self.client.patch(f"/hr/candidates/{cid9}", json={"stage": "applied"}).status_code, 200)
        self.assertEqual(self._hire(cid9).status_code, 200)
        # Hired is final.
        self.assertEqual(self.client.patch(f"/hr/candidates/{cid9}", json={"stage": "offer"}).status_code, 409)


class ChangeLetterJourney(Dec15Case):
    """One letter for a promotion, a pay change and a role change (Neil, 12/15/2026)."""

    def _start(self, who, change_type, role_id="", pay=None, reason="Annual review"):
        eid = self._emp(who).id
        return self.client.post(f"/hr/employees/{eid}/promotion/start", json={
            "inputs": {"change_type": change_type, "role_id": role_id, "effective_date": "2027-01-01",
                       "reason": reason}, "pay": pay})

    def _letter_text(self, ev_id):
        review = self.client.get(f"/hr/life-events/{ev_id}/review")
        self.assertEqual(review.status_code, 200, review.text)
        review = review.json()
        self.assertEqual(review["problems"], [], review["problems"])
        pdf = self.client.get(f"/hr/life-events/{ev_id}/documents/{review['documents'][0]['documentId']}/pdf")
        self.assertEqual(pdf.status_code, 200, pdf.text[:300])
        text = " ".join(p.extract_text() for p in PdfReader(io.BytesIO(pdf.content)).pages)
        return review, " ".join(text.split())

    def _party(self, rid, email):
        self.db.expire_all()
        return self.db.query(models.HrSignParty).filter_by(request_id=rid, email=email).first()

    def _sign(self, party):
        c = self.client
        self.assertEqual(c.post(f"/esign/public/{party.token}/consent", json={"agreed": True}).status_code, 200)
        self.assertEqual(c.post(f"/esign/public/{party.token}/otp/request", json={"channel": "email"}).status_code, 200)
        r = c.post(f"/esign/public/{party.token}/otp/verify", json={"code": self.codes[party.email]})
        self.assertEqual(r.status_code, 200, r.text)
        req = self.db.query(models.HrSignRequest).filter_by(id=party.request_id).first()
        ticks = {f["id"]: True for f in list(req.fields or []) + [g for d in (req.documents or []) for g in d.get("fields") or []]
                 if f.get("type") == "check" and f.get("role") == party.role_key}
        r = c.post(f"/esign/public/{party.token}/sign", json={
            "consent": True, "signature_kind": "typed", "signature_data": party.name, "field_values": ticks,
            "format_demonstrated": "pdf_rendered_in_session", "pages_viewed": 1, "pages_total": 1})
        self.assertEqual(r.status_code, 200, r.text)

    def _send_and_sign(self, ev_id, review, who):
        r = self.client.post(f"/hr/life-events/{ev_id}/verify-and-send",
                             json={"excluded_ack": True, "seen": review["seen"]})
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        ev = self.db.query(models.HrLifeEvent).filter_by(id=ev_id).one()
        self._sign(self._party(ev.sign_request_id, who))
        self._sign(self._party(ev.sign_request_id, HR))          # the company countersigns
        self.db.expire_all()
        ev = self.db.query(models.HrLifeEvent).filter_by(id=ev_id).one()
        self.assertEqual(ev.status, "completed", ev.apply_note)
        return ev

    def _role_of(self, email):
        self.db.expire_all()
        return [m.group_id for m in self.db.query(models.NexusGroupMember).filter_by(email=email)
                if m.group_id.startswith("jr-")]

    def test_promotion_prints_both_sentences_then_the_new_job_description(self):
        r = self._start(AMANDA, "promotion", "jr-asm2", {"base": 24, "payBasis": "hourly", "currency": "USD"})
        self.assertEqual(r.status_code, 200, r.text)
        review, text = self._letter_text(r.json()["id"])
        self.assertIn("You have been promoted from ASM 1 to ASM 2.", text)
        self.assertIn("Your pay changes from $20.00 per hour to $24.00 per hour.", text)
        ev = self._send_and_sign(r.json()["id"], review, AMANDA)
        # Folded in at send: the new role's job description, then the read-it page the employee ticks.
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).one()
        fields = list(req.fields or []) + [f for d in (req.documents or []) for f in d.get("fields") or []]
        self.assertTrue(any(f.get("type") == "check" and f.get("role") == "employee" and f.get("required")
                            for f in fields), fields)
        emp = self._emp(AMANDA)
        self.assertEqual((emp.job_title, float(emp.compensation["base"])), ("ASM 2", 24.0))
        self.assertEqual(self._role_of(AMANDA), ["jr-asm2"])

    def test_pay_change_same_role_half_pay(self):
        r = self._start(PRIYA, "pay_change", pay={"base": 20, "payBasis": "hourly", "currency": "USD"},
                        reason="Half time from January")
        self.assertEqual(r.status_code, 200, r.text)
        review, text = self._letter_text(r.json()["id"])
        self.assertIn("Your role as ASM 1 stays the same.", text)
        self.assertIn("Your pay changes from $40.00 per hour to $20.00 per hour.", text)
        ev = self._send_and_sign(r.json()["id"], review, PRIYA)
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).one()
        fields = list(req.fields or []) + [f for d in (req.documents or []) for f in d.get("fields") or []]
        self.assertFalse(any(f.get("type") == "check" for f in fields))     # same role: no job description
        emp = self._emp(PRIYA)
        self.assertEqual((emp.job_title, float(emp.compensation["base"])), ("ASM 1", 20.0))
        self.assertEqual(float(emp.compensation["history"][0]["base"]), 40.0)
        self.assertEqual(self._role_of(PRIYA), ["jr-asm1"])
        self.assertTrue(ev.apply_note.startswith("Pay Change: new pay"), ev.apply_note)

    def test_role_change_without_pay_says_the_pay_stays(self):
        r = self._start(BOB, "role_change", "jr-asm2")
        self.assertEqual(r.status_code, 200, r.text)
        review, text = self._letter_text(r.json()["id"])
        self.assertIn("Your role changes from ASM 1 to ASM 2.", text)
        self.assertIn("Your pay does not change.", text)
        self._send_and_sign(r.json()["id"], review, BOB)
        self.assertEqual(float(self._emp(BOB).compensation["base"]), 22.0)

    def test_pay_change_refusals(self):
        same = self._start(PRIYA, "pay_change", pay={"base": 40, "payBasis": "hourly", "currency": "USD"})
        self.assertIn(same.status_code, (400, 409), same.text)
        self.assertIn("their pay now", same.json()["detail"])
        none = self._start(PRIYA, "pay_change", pay=None)
        self.assertIn("Enter the new pay", none.json()["detail"])
        self._as(PLAIN)                       # no Pay & Benefits: pay cannot be entered at all
        r = self._start(PRIYA, "pay_change", pay={"base": 25, "payBasis": "hourly", "currency": "USD"})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(self.db.query(models.HrLifeEvent).count(), 0)


if __name__ == "__main__":
    unittest.main()
