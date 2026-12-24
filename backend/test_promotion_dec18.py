"""Promotion fixes from the 12/18/2026 call (Neil, Charmi, Pranshu):

- a person's own manager may start a promotion; HR still checks and sends it;
- nothing takes effect until the LAST signature, and then the new pay is on
  People and on the Time Sheet's rate;
- a company signature not saved yet (Signs Once) holds nothing back;
- a document can be added to a promotion letter, and its wording changed for
  that person;
- pay already on file changes only through Change Pay.

    python -m pytest test_promotion_dec18.py
"""
import io

from pypdf import PdfReader

import models
from test_e2e_hr_dec15 import AMANDA, BOB, CO, HR, MGR, PLAIN, PRIYA, ChangeLetterJourney

RAISE = {"base": 24, "payBasis": "hourly", "currency": "USD"}


def _doc(*nodes):
    return {"pages": [{"id": "p1", "json": {"type": "doc", "content": list(nodes)}}]}


def _p(text):
    return {"type": "paragraph", "content": [{"type": "text", "text": text}]}


class PromotionDec18Tests(ChangeLetterJourney):
    def setUp(self):
        super().setUp()
        # The base case keeps time-clock rates between tests; these tests read them.
        for m in (models.PayrollRate, models.PayrollRateHistory):
            self.db.query(m).delete()
        # Whoever edits pay here holds Pay & Benefits as an editor.
        self.db.query(models.NexusGroup).filter_by(id="g-comp").update({"allowed_modules": "hr:editor,hr_comp:editor"})
        self.db.commit()
        self._as(HR)

    def _rate(self, email):
        self.db.expire_all()
        row = self.db.query(models.PayrollRate).filter_by(employee_email=email).first()
        return float(row.hourly_rate) if row is not None else None

    def test_nothing_changes_until_the_last_signature_then_pay_is_on_people_and_the_time_sheet(self):
        r = self._start(AMANDA, "promotion", "jr-asm2", RAISE)
        self.assertEqual(r.status_code, 200, r.text)
        review, _text = self._letter_text(r.json()["id"])
        r2 = self.client.post(f"/hr/life-events/{r.json()['id']}/verify-and-send",
                              json={"excluded_ack": True, "seen": review["seen"]})
        self.assertEqual(r2.status_code, 200, r2.text)
        self.db.expire_all()
        ev = self.db.query(models.HrLifeEvent).filter_by(id=r.json()["id"]).one()
        # Amanda signs: it is still not in effect - the company has not signed.
        self._sign(self._party(ev.sign_request_id, AMANDA))
        emp = self._emp(AMANDA)
        self.assertEqual((emp.job_title, float(emp.compensation["base"])), ("ASM 1", 20.0))
        self.assertNotEqual(self._rate(AMANDA), 24.0)
        # The countersignature is the last one: now it is everywhere.
        self._sign(self._party(ev.sign_request_id, HR))
        emp = self._emp(AMANDA)
        self.assertEqual((emp.job_title, float(emp.compensation["base"]), emp.compensation["effectiveDate"]),
                         ("ASM 2", 24.0, "2027-01-01"))
        self.assertEqual(float(emp.compensation["history"][0]["base"]), 20.0)       # what it was is kept
        self.assertEqual(self._rate(AMANDA), 24.0)                                  # the Time Sheet's rate
        history = self.db.query(models.PayrollRateHistory).filter_by(employee_email=AMANDA).all()
        self.assertIn(("2027-01-01", 24.0), [(h.effective_date, float(h.hourly_rate)) for h in history])

    def test_their_own_manager_starts_it_and_hr_checks_and_sends_it(self):
        self._as(MGR)
        eid = self._emp(AMANDA).id
        body = {"inputs": {"change_type": "promotion", "role_id": "jr-asm2", "effective_date": "2027-01-01",
                           "reason": "Runs the store alone on weekends", "salary_text": "$24.00 per hour"},
                "pay": RAISE}
        self.assertEqual(self.client.post(f"/hr/employees/{eid}/promotion/preview", json=body).status_code, 200)
        r = self.client.post(f"/hr/employees/{eid}/promotion/start", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        ev = self.db.query(models.HrLifeEvent).filter_by(id=r.json()["id"]).one()
        self.assertEqual((ev.created_by, ev.status), (MGR, "review"))
        self.assertFalse(ev.pay)                                 # a manager sets no payroll pay - HR does
        self.assertNotIn("pay", {k for k, v in r.json().items() if v and k == "pay"})
        # HR is told it is ready to check; nothing has gone to Amanda.
        bells = [n.title for n in self.db.query(models.NexusNotification).filter_by(recipient=HR)]
        self.assertIn("Ready to Verify - Promotion Letter for Amanda Ray", bells)
        self.assertIsNone(ev.sign_request_id or None)
        # A manager cannot check and send their own letter, change pay alone, or promote someone else's report.
        review = self.client.get(f"/hr/life-events/{ev.id}/review")
        self.assertEqual(review.status_code, 403, review.text)
        r = self.client.post(f"/hr/employees/{self._emp(BOB).id}/promotion/start",
                             json={"inputs": {**body["inputs"], "change_type": "pay_change"}})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(self.client.post(f"/hr/employees/{self._emp(PLAIN).id}/promotion/start", json=body).status_code, 404)
        self._as(HR)
        self.assertEqual(self.client.get(f"/hr/life-events/{ev.id}/review").status_code, 200)

    def test_the_finished_letter_is_seen_before_anything_starts(self):
        # Charmi, 12/23/2026. HR sees it with the new pay; the manager with the pay they typed, never payroll's.
        import base64
        eid = self._emp(AMANDA).id
        inputs = {"change_type": "promotion", "role_id": "jr-asm2", "effective_date": "2027-01-01", "reason": "Ready"}

        def text(body):
            r = self.client.post(f"/hr/employees/{eid}/promotion/letter-preview", json=body)
            self.assertEqual(r.status_code, 200, r.text)
            pdf = PdfReader(io.BytesIO(base64.b64decode(r.json()["pdf"])))
            return " ".join(" ".join(p.extract_text() for p in pdf.pages).split())
        hr = text({"inputs": inputs, "pay": RAISE})
        self.assertIn("ASM 2", hr)
        self.assertIn("Trains new ASM 1s", hr)              # the job description that goes with it
        self.assertIn("$20.00 per hour to $24.00 per hour", hr)
        self._as(MGR)
        mine = text({"inputs": {**inputs, "salary_text": "$24.50 per hour"}, "pay": RAISE})
        self.assertIn("$24.50 per hour", mine)
        self.assertNotIn("20.00", mine)
        # Not their report: not theirs to see. And nothing was kept, nobody told.
        r = self.client.post(f"/hr/employees/{self._emp(PLAIN).id}/promotion/letter-preview", json={"inputs": inputs})
        self.assertEqual(r.status_code, 404, r.text)
        self.db.expire_all()
        for m in (models.HrLifeEvent, models.Document, models.NexusNotification):
            self.assertEqual(self.db.query(m).count(), 0, m.__name__)

    def test_the_email_and_the_bell_open_that_letter_in_their_company_name(self):
        import json
        import hr_life_events as hle
        co = self.db.query(models.HrEntity).filter_by(id=CO).one()
        co.logo_url = "https://x.supabase.co/logo-ops.png"
        self.db.commit()
        self._as(MGR)
        ev_id = self._start(AMANDA, "promotion", "jr-asm2").json()["id"]
        self.db.expire_all()
        ev = self.db.query(models.HrLifeEvent).filter_by(id=ev_id).one()
        bell = self.db.query(models.NexusNotification).filter_by(recipient=HR, ref_id=ev_id).one()
        action = bell.action if isinstance(bell.action, dict) else json.loads(bell.action)
        self.assertEqual(action["sub"], f"hr-review-{ev_id}")
        _subject, html = hle.promotion_approval_email(self.db, ev)
        self.assertIn(f"/hr/hr-review-{ev_id}", html)
        self.assertIn("logo-ops.png", html)
        self.assertNotIn("Greens Global", html)
        co.logo_url = ""                          # no logo: the company's name stands there
        self.db.commit()
        _subject, html = hle.promotion_approval_email(self.db, ev)
        self.assertIn("Greens Ops", html)
        self.assertNotIn("Greens Global", html)

    def test_a_company_signature_not_saved_yet_holds_nothing_back(self):
        self.db.query(models.HrPacketSetting).filter_by(id="s-promo").update({"flow": [
            {"key": "employee", "role": "employee", "action": "sign"},
            {"key": "company", "role": "hr", "action": "sign", "once": True}]})
        self.db.commit()
        r = self._start(AMANDA, "promotion", "jr-asm2", RAISE)
        review = self.client.get(f"/hr/life-events/{r.json()['id']}/review").json()
        self.assertEqual([s["signed"] for s in review["signOnce"]], [False])
        self.assertTrue(review["canVerify"], review["problems"])
        self._send_and_sign(r.json()["id"], review, AMANDA)       # Amanda first, then HR - no Sign Once step
        self.assertEqual(self._emp(AMANDA).job_title, "ASM 2")

    def test_a_document_is_added_to_the_letter_and_reworded_for_them(self):
        from routers.documents import _clean_field_defs
        content = _doc(_p("You now drive company truck 1."), {"type": "signatureBlock", "attrs": {"role": "employee"}})
        meta = {"fieldDefs": _clean_field_defs([]), "signerRoles": [], "mergeOverrides": {}, "letterheadId": "",
                "requiresLetterhead": False}
        self.db.add(models.DocTemplate(id="t-truck", name="Truck Addendum", category="hr", status="active", version=1,
                                       content=content, department="", published_version=1, published_meta=meta))
        self.db.add(models.DocTemplateVersion(id="v-t-truck", template_id="t-truck", version_no=1, content=content))
        self.db.commit()
        r = self._start(BOB, "promotion", "jr-asm2", RAISE)
        eid = r.json()["id"]
        before = self.client.get(f"/hr/life-events/{eid}/review").json()
        self.assertEqual(before["offer"]["addedDocs"], [])
        r = self.client.patch(f"/hr/life-events/{eid}/values", json={"inputs": {"extra_docs": ["t-truck"]}})
        self.assertEqual(r.status_code, 200, r.text)
        after = r.json()
        self.assertEqual([d["id"] for d in after["offer"]["addedDocs"]], ["t-truck"])
        # It goes out WITH the letter: it is one of the letter's own documents now, and can be reworded.
        added = [d for d in after["documents"] if d.get("templateId") == "t-truck"]
        self.assertEqual(len(added), 1, [d.get("templateName") for d in after["documents"]])
        self.assertEqual(after["problems"], [], after["problems"])
        self.assertTrue(added[0]["canReword"])
        url = f"/hr/life-events/{eid}/documents/{added[0]['documentId']}/wording"
        self.assertEqual(self.client.get(url).status_code, 200)
        mine = _doc(_p("You now drive company truck 1 on weekdays."), {"type": "signatureBlock", "attrs": {"role": "employee"}})
        r = self.client.put(url, json={"content": mine})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue([d for d in r.json()["documents"] if d.get("templateId") == "t-truck"][0]["reworded"])
        # Taken off again: the letter is as it was.
        r = self.client.patch(f"/hr/life-events/{eid}/values", json={"inputs": {"extra_docs": []}})
        self.assertEqual([d.get("templateId") for d in r.json()["documents"]], [d.get("templateId") for d in before["documents"]])

    def test_pay_on_file_changes_only_through_change_pay(self):
        url = f"/hr/employees/{self._emp(PRIYA).id}/compensation"
        r = self.client.put(url, json={"compensation": {"base": "45", "payBasis": "hourly", "currency": "USD"}})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("Change Pay", r.json()["detail"])
        self.assertEqual(float(self._emp(PRIYA).compensation["base"]), 40.0)
        # The same pay written another way is not a change, and the rest of the tab still saves.
        r = self.client.put(url, json={"compensation": {"base": "40.00", "payBasis": "hourly", "currency": "USD"}})
        self.assertEqual(r.status_code, 200, r.text)
        # The first pay ever entered for someone is still typed here.
        r = self.client.put(f"/hr/employees/{self._emp(MGR).id}/compensation",
                            json={"compensation": {"base": "6000", "payBasis": "salary", "frequency": "monthly", "currency": "USD"}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(float(self._emp(MGR).compensation["base"]), 6000.0)
        self.assertEqual(CO, self._emp(MGR).company)

    def test_hr_is_emailed_and_briefed_until_they_approve_a_promotion_a_manager_started(self):
        import time
        import daily_briefing
        import role_change as rc
        mails, real = [], rc.send_emails
        rc.send_emails = lambda batch: mails.extend(batch)
        try:
            self._as(MGR)
            eid = self._emp(AMANDA).id
            r = self.client.post(f"/hr/employees/{eid}/promotion/start", json={"inputs": {
                "change_type": "promotion", "role_id": "jr-asm2", "effective_date": "2027-01-01",
                "reason": "Runs the store alone on weekends"}})
            self.assertEqual(r.status_code, 200, r.text)
            ev_id = r.json()["id"]
            for _ in range(60):                                  # the email leaves once the letter is saved
                if mails:
                    break
                time.sleep(0.1)
            self.assertEqual([m[0] for m in mails], [HR])
            to, subject, html = mails[0]
            self.assertEqual(subject, "Promotion to approve - Amanda Ray")
            for words in ("Max Mgr started a promotion for Amanda Ray", "ASM 1", "ASM 2", "01/01/2027",
                          "Runs the store alone on weekends", "Check And Send"):
                self.assertIn(words, html)
            self.assertNotIn("$", html)                          # never the pay
            # Every morning until HR approves it - and never in the manager's briefing.
            titles = lambda who: [x["title"] for x in daily_briefing._packet_verify_rows(self.db, who)]   # noqa: E731
            self.assertEqual(titles(HR), ["Verify Promotion Letter - Amanda Ray"])
            self.assertEqual(titles(MGR), [])
            self._as(HR)
            review = self.client.get(f"/hr/life-events/{ev_id}/review").json()
            sent = self.client.post(f"/hr/life-events/{ev_id}/verify-and-send",
                                    json={"excluded_ack": True, "seen": review["seen"]})
            self.assertEqual(sent.status_code, 200, sent.text)
            self.db.expire_all()
            self.assertEqual(titles(HR), [])                     # approved: nothing left to say

            # One HR starts themselves: they are already looking at it - no email to themselves.
            mails.clear()
            r = self._start(PRIYA, "promotion", "jr-asm2", RAISE)
            self.assertEqual(r.status_code, 200, r.text)
            time.sleep(1.0)
            self.assertEqual(mails, [])
        finally:
            rc.send_emails = real

