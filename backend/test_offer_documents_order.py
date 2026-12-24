"""A role's documents go WITH the offer letter, in the role's order (Pranshu,
11/04/2026): "if we put NDA at 1st order then in offer letter candidate will
see offer letter, NDA then Job description". One document to sign.

    python -m pytest test_offer_documents_order.py
"""
import base64
import io
import unittest

from pypdf import PdfReader

import database
import hr_packet_docs as hpd
import models
from test_hr_offer import CO, HR, OfferCase, _tpl
from test_hr_packet_review import _doc, _p, _sig


class OfferOrderTests(OfferCase):
    def _role(self, order):
        db = database.SessionLocal()
        _tpl(db, "t-role-nda", "Confidentiality Agreement", _doc(_p("NDA TERMS FOR ", "{{full_name}}"), _sig("employee")), category="hr")
        db.add(models.NexusGroup(id="jr-ord", name="Analyst", is_job_role=1, company_id=CO, department="Accounting",
                                 job_description="Reconciles accounts.", offer_docs=order))
        db.commit()
        db.close()

    def _preview_text(self, **where):
        r = self.client.post("/hr/candidates/cand-1/offer/preview", json={
            "inputs": {"worker_type": "employee", "employment_type": "full_time", "job_title": "Analyst", "role_id": "jr-ord", **where,
                       "start_date": "2030-11-02", "offer_expires": "2030-10-28", "backup_manager_email": HR, "work_location": "Irvine, CA",
                       "merge": {"probation_period": "90 days"}, "jd_template_id": "t-jd"},
            "pay": {"base": 85000, "payBasis": "salary", "frequency": "annual", "currency": "USD"}})
        self.assertEqual(r.status_code, 200, r.text)
        return "".join(pg.extract_text() or "" for pg in PdfReader(io.BytesIO(base64.b64decode(r.json()["pdf"]))).pages)

    def test_nda_first_then_the_job_description(self):
        self._role([{"kind": "doc", "templateId": "t-role-nda"}, {"kind": "jd"}])
        text = self._preview_text()
        at = [text.find(x) for x in ("we offer you", "NDA TERMS", "Reconciles accounts")]
        self.assertTrue(all(i >= 0 for i in at), at)
        self.assertEqual(at, sorted(at))                         # letter, NDA, job description
        self.assertNotIn("Job Description Acknowledgment", text)  # no tick page (12/15/2026)

    def test_the_job_description_first_when_placed_first(self):
        self._role([{"kind": "jd"}, {"kind": "doc", "templateId": "t-role-nda"}])
        text = self._preview_text()
        self.assertLess(text.find("Reconciles accounts"), text.find("NDA TERMS"))

    def test_the_role_saves_its_order_and_says_it_back(self):
        import auth
        self._role([])
        db = database.SessionLocal()
        db.add(models.NexusRole(email=HR, role="owner"))         # roles are an administrator's to change
        db.commit()
        db.close()
        auth._role_cache.clear()
        r = self.client.put("/jobroles/jr-ord", json={"offer_docs": [{"kind": "doc", "templateId": "t-role-nda"}, {"kind": "jd"},
                                                                       {"kind": "jd"}, {"kind": "doc", "templateId": "t-role-nda"}]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["offer_docs"], [{"kind": "doc", "templateId": "t-role-nda", "name": "Confidentiality Agreement",
                                                   "country": "", "region": ""},
                                                  {"kind": "jd"}])     # each once, for every hire
        self.assertEqual(self.client.put("/jobroles/jr-ord", json={"offer_docs": [{"kind": "doc", "templateId": "gone"}]}).status_code, 400)

    # Pranshu with Neil's agreement, 12/06/2026: a role may send its offer with no job description.
    def test_a_role_without_the_job_description_sends_none(self):
        self._role([{"kind": "no_jd"}, {"kind": "doc", "templateId": "t-role-nda"}])
        text = self._preview_text()
        self.assertIn("NDA TERMS", text)
        self.assertNotIn("Reconciles accounts", text)
        self.assertNotIn("Job Description Acknowledgment", text)

    def test_taking_the_job_description_off_is_saved_and_said_back(self):
        import auth
        self._role([])
        db = database.SessionLocal()
        db.add(models.NexusRole(email=HR, role="owner"))
        db.commit()
        db.close()
        auth._role_cache.clear()
        r = self.client.put("/jobroles/jr-ord", json={"offer_docs": [{"kind": "no_jd"}, {"kind": "doc", "templateId": "t-role-nda"}]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["offer_docs"], [{"kind": "doc", "templateId": "t-role-nda", "name": "Confidentiality Agreement",
                                                   "country": "", "region": ""}])
        r = self.client.put("/jobroles/jr-ord", json={"offer_docs": [{"kind": "no_jd"}, {"kind": "jd"}]})
        self.assertEqual(r.json()["offer_docs"], [{"kind": "jd"}])                  # put back: the job description wins

    def test_offer_order_puts_the_job_description_first_by_default(self):
        self.assertEqual(hpd.offer_order({"role_offer_docs": [{"kind": "doc", "templateId": "a"}]}), ["jd", "a"])
        self.assertEqual(hpd.offer_order({}), ["jd"])
        self.assertEqual(hpd.offer_order({"role_offer_docs": [{"kind": "no_jd"}, {"kind": "doc", "templateId": "a"}]}), ["a"])



class WhoItIsForTests(OfferCase):
    """An offer document may be kept for one country or state (Pranshu, 12/21/2026),
    like a hiring packet document: it goes only with offers for hires there."""

    def setUp(self):
        super().setUp()
        import auth
        db = database.SessionLocal()
        _tpl(db, "t-us-nda", "US Confidentiality Agreement", _doc(_p("US NDA TERMS FOR ", "{{full_name}}"), _sig("employee")),
             category="hr")
        _tpl(db, "t-ca-notice", "California Notice", _doc(_p("CALIFORNIA NOTICE FOR ", "{{full_name}}")), category="hr")
        _tpl(db, "t-in-nda", "India Confidentiality Agreement", _doc(_p("INDIA NDA TERMS FOR ", "{{full_name}}"), _sig("employee")),
             category="hr")
        db.add(models.NexusGroup(id="jr-ord", name="Analyst", is_job_role=1, company_id=CO, department="Accounting",
                                 job_description="Reconciles accounts.", offer_docs=[]))
        db.add(models.NexusRole(email=HR, role="owner"))
        db.commit()
        db.close()
        auth._role_cache.clear()

    def _save(self, rows):
        return self.client.put("/jobroles/jr-ord", json={"offer_docs": rows})

    def _preview_text(self, **where):
        return OfferOrderTests._preview_text(self, **where)

    def test_the_role_keeps_who_each_offer_document_is_for(self):
        r = self._save([{"kind": "jd"}, {"kind": "doc", "templateId": "t-us-nda", "country": "us"},
                        {"kind": "doc", "templateId": "t-ca-notice", "country": "US", "region": "ca"},
                        {"kind": "doc", "templateId": "t-in-nda", "country": "IN"}])
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([(d.get("templateId", "jd"), d.get("country"), d.get("region")) for d in r.json()["offer_docs"]],
                         [("jd", None, None), ("t-us-nda", "US", ""), ("t-ca-notice", "US", "CA"), ("t-in-nda", "IN", "")])
        # A country that is not a code, or a state with no country, is refused with what to do.
        r = self._save([{"kind": "doc", "templateId": "t-us-nda", "country": "United States"}])
        self.assertEqual((r.status_code, r.json()["detail"]), (400, "Pick the country a role document is for from the list."))
        r = self._save([{"kind": "doc", "templateId": "t-us-nda", "region": "CA"}])
        self.assertEqual((r.status_code, r.json()["detail"]), (400, "A state goes with a country - pick the country first."))

    def test_each_hire_gets_only_the_documents_for_where_they_work(self):
        self.assertEqual(self._save([{"kind": "jd"}, {"kind": "doc", "templateId": "t-us-nda", "country": "US"},
                                     {"kind": "doc", "templateId": "t-ca-notice", "country": "US", "region": "CA"},
                                     {"kind": "doc", "templateId": "t-in-nda", "country": "IN"}]).status_code, 200)
        california = self._preview_text(country="US", region="CA")
        self.assertIn("US NDA TERMS", california)
        self.assertIn("CALIFORNIA NOTICE", california)
        self.assertNotIn("INDIA NDA TERMS", california)
        texas = self._preview_text(country="US", region="TX")
        self.assertIn("US NDA TERMS", texas)
        self.assertNotIn("CALIFORNIA NOTICE", texas)
        india = self._preview_text(worker_type="contractor", country="IN", region="")
        self.assertIn("INDIA NDA TERMS", india)
        self.assertNotIn("US NDA TERMS", india)
        self.assertNotIn("CALIFORNIA NOTICE", india)
        self.assertIn("Reconciles accounts", india)            # the job description goes to every hire

    def test_a_document_for_every_hire_still_goes_to_all(self):
        self.assertEqual(self._save([{"kind": "doc", "templateId": "t-us-nda"}, {"kind": "jd"}]).status_code, 200)
        self.assertIn("US NDA TERMS", self._preview_text(worker_type="contractor", country="IN", region=""))

    def test_offer_order_by_place(self):
        rows = [{"kind": "doc", "templateId": "us", "country": "US"}, {"kind": "jd"},
                {"kind": "doc", "templateId": "ca", "country": "US", "region": "CA"}, {"kind": "doc", "templateId": "all"}]
        self.assertEqual(hpd.offer_order({"role_offer_docs": rows, "country": "US", "region": "CA"}), ["us", "jd", "ca", "all"])
        self.assertEqual(hpd.offer_order({"role_offer_docs": rows, "country": "US", "region": "TX"}), ["us", "jd", "all"])
        self.assertEqual(hpd.offer_order({"role_offer_docs": rows, "country": "IN"}), ["jd", "all"])
        self.assertEqual(hpd.offer_order({"role_offer_docs": rows}), ["us", "jd", "ca", "all"])     # no place known: all


if __name__ == "__main__":
    unittest.main()
