"""
A typed phone is saved in the one standard form (Neil, 12/29/2026) - the save
paths that go through phone_format.py outside People:

  * a loan's officer (loan_officer.py);
  * a lease's contact (routers/leasing.py);
  * an investor (routers/investor_relations.py).

A number with no code is a US one unless the record's address ends in India;
a number that is not plainly one number is kept as typed.

The others are pinned beside their own modules: a candidate from the careers
page (test_careers_public.py), a competitor (test_ops_cma.py), a guest
(test_external_auth.py), the Microsoft 365 sync (test_phone_m365.py) and the
signing email's sender (test_esign_copy_and_contacts.py).

Throwaway sqlite file, no network. Run: python -m pytest test_phone_saves.py -q
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import database                                    # noqa: E402
import loan_officer                                # noqa: E402
import models                                      # noqa: E402
from routers import investor_relations as ir       # noqa: E402
from routers import leasing                        # noqa: E402

USER = {"email": "ir.editor@greensglobal.com", "role": "manager", "level": 3}


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class LoanOfficerTests(unittest.TestCase):
    def test_the_phone_is_saved_in_the_standard_form(self):
        kept = loan_officer.clean({"name": " Dana  Reyes ", "phone": "916.555.0142", "email": "dana@bank.example"})
        self.assertEqual(kept, {"name": "Dana Reyes", "phone": "+1 (916) 555-0142", "email": "dana@bank.example"})
        self.assertEqual(loan_officer.clean({"phone": "+19165550142"})["phone"], "+1 (916) 555-0142")
        self.assertEqual(loan_officer.clean({"phone": "+1 (916) 555-0142"})["phone"], "+1 (916) 555-0142")

    def test_an_extension_is_kept_as_typed_and_nobody_is_still_nobody(self):
        self.assertEqual(loan_officer.clean({"phone": "916-555-0142 x7"})["phone"], "916-555-0142 x7")
        self.assertIsNone(loan_officer.clean({"name": " ", "phone": ""}))
        self.assertIsNone(loan_officer.clean(None))

    def test_one_stored_the_old_way_reads_in_the_standard_form(self):
        seen = loan_officer.view({"loan_officer": {"name": "Dana Reyes", "phone": "9165550142", "email": ""}})
        self.assertEqual(seen["loanOfficer"]["phone"], "+1 (916) 555-0142")


class LeaseContactTests(unittest.TestCase):
    def _clean(self, **kw):
        return leasing._clean(leasing.LeaseBody(propertyName="910 SECR - Ste 100", tenantName="Acme Dental", **kw))

    def test_the_phone_is_saved_in_the_standard_form(self):
        self.assertEqual(self._clean(phone="760-555-0100")["phone"], "+1 (760) 555-0100")
        self.assertEqual(self._clean(phone=" (760) 555-0100 ")["phone"], "+1 (760) 555-0100")
        self.assertEqual(self._clean(phone="+17605550100", mailingAddress="4 MG Road, Mumbai 400001, India")["phone"],
                         "+1 (760) 555-0100")                                    # its own code wins

    def test_an_address_that_ends_in_india_reads_a_number_with_no_code(self):
        self.assertEqual(self._clean(phone="98765 43210", mailingAddress="4 MG Road, Mumbai 400001, India")["phone"],
                         "+91 98765 43210")
        self.assertEqual(self._clean(phone="9876543210", mailingAddress="100 India St, San Diego, CA 92101")["phone"],
                         "+1 (987) 654-3210")

    def test_what_is_not_one_number_is_kept_and_empty_stays_empty(self):
        self.assertEqual(self._clean(phone="760-555-0100 ext. 4")["phone"], "760-555-0100 ext. 4")
        self.assertEqual(self._clean()["phone"], "")


class InvestorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        self.db.query(models.IrInvestor).delete()
        self.db.commit()

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def _stored(self, vid):
        self.db.expire_all()
        return self.db.get(models.IrInvestor, vid).phone

    def test_a_new_investors_phone_is_saved_in_the_standard_form(self):
        us = ir.create_investor(ir.InvestorIn(displayName="A Trust", phone="949.400.3330",
                                              address="1 Main St, Irvine, CA 92602"), USER, self.db)
        india = ir.create_investor(ir.InvestorIn(displayName="B Family", phone="9876543211",
                                                 address="4 MG Road, Mumbai 400001, India"), USER, self.db)
        self.assertEqual((us["phone"], self._stored(us["id"])), ("+1 (949) 400-3330", "+1 (949) 400-3330"))
        self.assertEqual(self._stored(india["id"]), "+91 98765 43211")

    def test_an_edit_reads_the_address_the_same_save_carries_else_the_one_on_file(self):
        v = ir.create_investor(ir.InvestorIn(displayName="C LLC", address="4 MG Road, Mumbai 400001, India"), USER, self.db)
        ir.update_investor(v["id"], ir.InvestorUpdate(phone="98765 43212"), USER, self.db)
        self.assertEqual(self._stored(v["id"]), "+91 98765 43212")                 # the address on file ends in India
        ir.update_investor(v["id"], ir.InvestorUpdate(phone="9494003330", address="1 Main St, Irvine, CA 92602"), USER, self.db)
        self.assertEqual(self._stored(v["id"]), "+1 (949) 400-3330")               # the new address is the one that reads it
        ir.update_investor(v["id"], ir.InvestorUpdate(notes="Called 12/29/2026"), USER, self.db)
        self.assertEqual(self._stored(v["id"]), "+1 (949) 400-3330")               # a save without the phone leaves it
        ir.update_investor(v["id"], ir.InvestorUpdate(phone="949-400-3330 x2"), USER, self.db)
        self.assertEqual(self._stored(v["id"]), "949-400-3330 x2")                 # kept as typed
        ir.update_investor(v["id"], ir.InvestorUpdate(phone=""), USER, self.db)
        self.assertEqual(self._stored(v["id"]), "")


if __name__ == "__main__":
    unittest.main()
