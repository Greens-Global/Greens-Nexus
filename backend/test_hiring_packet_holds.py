"""A hiring packet the person has signed never expires on HR (12/28/2026).

Its signing date is the start date, but HR signs Form I-9 Section 2 up to 3
business days after it. The night in between expired the packet: Section 2 was
refused, and starting again asked the new hire for everything a second time.

    python -m pytest test_hiring_packet_holds.py -q
"""
import unittest

import database
import models
from routers import esign
from test_federal_forms_packets import HR, MGR, FederalPacketCase, _fill

DAY = "2030-11-04"


class HoldTests(FederalPacketCase):
    def _sent(self):
        self._setting()
        eid = self._start(inputs={"job_title": "Analyst", "start_date": DAY, "offer_expires": DAY,
                                  "manager_email": MGR, "employment_type": "full_time"})["id"]
        self._verify(eid)
        return eid

    def test_signed_by_the_person_it_waits_for_the_company_with_no_end_date(self):
        eid = self._sent()
        req = self._req(eid)
        self.assertEqual(req.expires_on, DAY)                       # still theirs to sign: it expires as before
        docs = self._by_kind(req)
        jane, _ = self._parties(req.id)
        self._gates(jane)
        v = {}
        for d in docs.values():
            v.update(_fill(d["fields"], "employee"))
        self._sign(jane, {**v, "w4-filing_single": "true", "i9-citizen_us": "true",
                          "direct_deposit-dd1_type_checking": "true", "direct_deposit-dd1_bank": "Chase"})
        req = self._req(eid)
        self.assertEqual((req.status, req.expires_on), ("pending", ""))
        self.assertEqual([n.title for n in self._bells(HR, "I-9")], ["I-9 Section 2 Due 11/07/2030 - Jane Doe"])
        db = database.SessionLocal()
        row = (db.query(models.HrSignEvent).filter_by(request_id=req.id, type="expiration_changed").one())
        self.assertIn("no expiration date (was 11/04/2030)", row.detail)
        db.close()

        # A check on any later day leaves it open, and HR signs Section 2.
        db = database.SessionLocal()
        esign._check_expiry(db, db.get(models.HrSignRequest, req.id))
        db.close()
        hr = self._parties(req.id)[1]
        self._gates(hr)
        r = self._sign(hr, {**_fill(docs["i9"]["fields"], "hr"), "i9-a1_title": "U.S. Passport", "i9-a1_authority": "DOS",
                            "i9-a1_number": "123456789", "i9-a1_expiry": "05/31/2032"})
        self.assertEqual(getattr(r, "status_code", 200), 200)
        self.assertEqual(self._req(eid).status, "completed")

    def test_not_signed_by_the_person_it_still_expires(self):
        eid = self._sent()
        db = database.SessionLocal()
        req = db.get(models.HrSignRequest, self._req(eid).id)
        req.expires_on = "2020-01-01"
        db.commit()
        esign._check_expiry(db, req)
        self.assertEqual(req.status, "expired")
        db.close()


del FederalPacketCase

if __name__ == "__main__":
    unittest.main()
