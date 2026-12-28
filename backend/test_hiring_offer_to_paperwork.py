"""From the offer to signed paperwork - what the 12/28/2026 hiring review found:

  * the pay the person signed is the pay People records: corrected at review
    as an amount, or the words and the amount disagree and nobody guesses;
  * someone coming back gets the pay on the offer they just signed;
  * a second Verify And Send while the first is finishing sends nothing;
  * an email corrected in Nexus Sign is corrected on the candidate too.

The hiring packet that no longer expires on HR is in
test_hiring_packet_holds.py (its own database).

    python -m pytest test_hiring_offer_to_paperwork.py -q
"""
import unittest
from unittest import mock

import database
import hr_life_events as hle
import models
from routers import esign
from test_hr_offer import OfferCase
from test_hr_packet_review import CAND, CO, HR

YEARLY = {"base": 85000, "payBasis": "salary", "frequency": "annual", "currency": "USD"}


class PayWordsTests(unittest.TestCase):
    def test_the_same_pay_said_another_way_agrees(self):
        biweekly = {"base": 3269.23, "payBasis": "salary", "frequency": "biweekly"}
        hourly = {"base": 22, "payBasis": "hourly"}
        for text, pay in (("$85,000.00 per year", YEARLY), ("$85K a year", YEARLY), ("$7,083.33 per month", YEARLY),
                          ("$85,000 per year", biweekly), ("$3,269.23 every two weeks ($85,000 a year)", biweekly),
                          ("$22.00 per hour plus 5% commission", hourly), ("$22 an hour, 40 hours a week", hourly),
                          ("85,000", YEARLY), ("As discussed", YEARLY), ("", YEARLY), ("$95,000 per year", {}),
                          ("Rs. 3.6 LPA", {"base": 30000, "payBasis": "salary", "frequency": "monthly"})):
            self.assertFalse(hle.pay_differs(text, pay), text)

    def test_another_figure_differs(self):
        for text, pay in (("$95,000.00 per year", YEARLY), ("$85,000 per month", YEARLY), ("95,000", YEARLY),
                          ("$25 per hour", {"base": 22, "payBasis": "hourly"})):
            self.assertTrue(hle.pay_differs(text, pay), text)


class PaperworkCase(OfferCase):
    def _emp(self, eid):
        self.db.expire_all()
        return self.db.query(models.NexusEmployee).filter_by(id=self._ev(eid).employee_id).one()

    def _titles(self, email=HR):
        self.db.expire_all()
        return [n.title for n in self.db.query(models.NexusNotification).filter_by(recipient=email)]

    def _capture_invites(self):
        sent = []
        esign._send_sign_email = lambda party, req, sender, custom=None: sent.append(custom) or (True, "")
        return sent


class PayTests(PaperworkCase):
    def test_pay_corrected_at_review_is_printed_emailed_and_recorded(self):
        sent = self._capture_invites()
        eid = self._offer().json()["id"]
        r = self.client.patch(f"/hr/life-events/{eid}/values",
                              json={"pay": {"base": 95000, "payBasis": "salary", "frequency": "annual"}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["payText"], r.json()["warnings"]), ("$95,000.00 per year", []))
        self._send_and_sign(eid)
        self.assertIn("95,000", sent[0][1])
        self.assertNotIn("85,000", sent[0][1])
        self.assertEqual(self._emp(eid).compensation["base"], 7916.67)       # monthly
        self.assertEqual(self._ev(eid).flags, [])

    def test_words_that_say_another_figure_warn_and_are_never_recorded_as_the_old_one(self):
        sent = self._capture_invites()
        eid = self._offer().json()["id"]
        r = self.client.patch(f"/hr/life-events/{eid}/values", json={"pay_values": {"salary": "$95,000.00 per year"}}).json()
        self.assertEqual(len(r["warnings"]), 1)
        self.assertIn("The letter says $95,000.00 per year, but the pay entered is $85,000.00 per year", r["warnings"][0])
        self._send_and_sign(eid)
        self.assertIn("$95,000.00 per year", sent[0][1])                       # the email says what the letter says
        self.assertNotIn("85,000", sent[0][1])
        self.assertFalse((self._emp(eid).compensation or {}).get("base"))
        flags = self._ev(eid).flags
        self.assertEqual([f["code"] for f in flags], ["pay_not_recorded"])
        self.assertNotRegex(flags[0]["message"], r"\d")                        # read without the pay grant: no amount
        self.assertEqual([t for t in self._titles() if t.startswith("Enter Pay")], ["Enter Pay for Jen Doe"])

    def test_words_that_add_to_the_same_pay_are_fine(self):
        eid = self._offer().json()["id"]
        r = self.client.patch(f"/hr/life-events/{eid}/values",
                              json={"pay_values": {"salary": "$85,000.00 per year plus a yearly bonus"}}).json()
        self.assertEqual(r["warnings"], [])
        self._send_and_sign(eid)
        self.assertEqual(self._emp(eid).compensation["base"], 7083.33)
        self.assertEqual(self._ev(eid).flags, [])


class RehireTests(PaperworkCase):
    def test_the_signed_offer_replaces_last_times_pay_and_keeps_it_in_the_history(self):
        mail = "jane.doe@greensglobal.com"
        db = database.SessionLocal()
        db.query(models.PayrollRate).delete()
        db.query(models.PayrollRateHistory).delete()
        db.add(models.NexusEmployee(
            id="id-old", employee_code="GG-042", work_email=mail, personal_email=CAND, first_name="Jane", last_name="Doe",
            company=CO, status="offboarded", job_title="Analyst",
            compensation={"base": 20, "payBasis": "hourly", "frequency": "biweekly", "currency": "USD",
                          "effectiveDate": "2024-01-01", "overtimeRule": "ca", "history": []}))
        db.add(models.PayrollRate(employee_email=mail, pay_type="hourly", hourly_rate=20, currency="USD"))
        db.commit()
        db.close()
        eid = self._offer().json()["id"]
        self._send_and_sign(eid)
        emp = self._emp(eid)
        self.assertEqual(emp.id, "id-old")
        comp = emp.compensation
        self.assertEqual((comp["base"], comp["payBasis"], comp["frequency"], comp["effectiveDate"]),
                         (7083.33, "salary", "monthly", "2030-11-02"))
        self.assertEqual(comp["overtimeRule"], "ca")                           # the rest of the record stays
        self.assertEqual([(h["base"], h["effectiveDate"]) for h in comp["history"]], [(20, "2024-01-01")])
        rate = self.db.query(models.PayrollRate).filter_by(employee_email=mail).one()
        self.assertEqual((rate.pay_type, rate.monthly_salary), ("fixed", 7083.33))
        rows = self.db.query(models.PayrollRateHistory).filter_by(employee_email=mail).all()
        # Their earlier time sheets are still priced at what they earned then.
        self.assertEqual(sorted((r.effective_date or "", r.pay_type, r.hourly_rate) for r in rows),
                         [("", "hourly", 20.0), ("2030-11-02", "fixed", 0.0)])


class SendOnceTests(PaperworkCase):
    def test_the_packet_is_marked_sent_in_the_envelopes_own_commit(self):
        """The commit that saves the envelope also lets the packet's lock go:
        a second press waiting on it must find the packet sent."""
        eid = self._offer().json()["id"]
        review, seen = self._review(eid), []
        real = esign.envelope_from_documents

        def finishing(db, user, **kw):
            out = real(db, user, **kw)
            if not seen:
                seen.append(None)
                seen[0] = self._verify(eid, review)              # the second press, right after that commit
            return out
        with mock.patch.object(esign, "envelope_from_documents", finishing):
            first = self._verify(eid, review)
        self.assertEqual((first.status_code, seen[0].status_code), (200, 409))
        self.db.expire_all()
        reqs = self.db.query(models.HrSignRequest).filter_by(link_id=eid).all()
        self.assertEqual([r.id for r in reqs], [self._ev(eid).sign_request_id])
        self.assertEqual(self.invited, [CAND])


class CorrectedEmailTests(PaperworkCase):
    TYPO = "jane.typo@gmail.com"

    def test_an_email_fixed_in_nexus_sign_is_fixed_on_the_candidate(self):
        db = database.SessionLocal()
        db.query(models.HrCandidate).filter_by(id="cand-1").update({"email": self.TYPO})
        db.commit()
        db.close()
        eid = self._offer().json()["id"]
        self.assertEqual(self._verify(eid, self._review(eid)).status_code, 200)
        rid = self._ev(eid).sign_request_id
        party = self._party(rid, self.TYPO)
        old = party.token
        self.invited.clear()
        r = self.client.patch(f"/esign/requests/{rid}/parties/{party.id}", json={"email": CAND})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.invited, [CAND])                                 # invited once, at the right address
        self.db.expire_all()
        cand = self.db.query(models.HrCandidate).filter_by(id="cand-1").one()
        self.assertEqual((cand.email, self._ev(eid).subject_email), (CAND, CAND))
        self.assertNotEqual(self._party(rid, CAND).token, old)
        self._sign(self._party(rid, CAND))
        self.assertEqual(self._wait_for_mail()[0], CAND)                       # their details link too

    def test_correcting_someone_else_leaves_the_candidate_alone(self):
        eid = self._offer().json()["id"]
        self.assertEqual(self._verify(eid, self._review(eid)).status_code, 200)
        ev = self._ev(eid)
        db = database.SessionLocal()
        req = db.get(models.HrSignRequest, ev.sign_request_id)
        other = models.HrSignParty(id="p-other", request_id=req.id, email=HR, name="HR", kind="internal", ordinal=9)
        self.assertFalse(hle.reroute_from_sign(db, req, other, "new@x.com", HR))
        self.assertEqual(db.get(models.HrCandidate, "cand-1").email, CAND)
        db.rollback()
        db.close()


del OfferCase, PaperworkCase

if __name__ == "__main__":
    unittest.main()
