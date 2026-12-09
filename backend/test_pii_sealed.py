"""Bank accounts, National IDs and PANs are sealed at rest (security pass,
12/09/2026; sealed_types.py, pii_backfill.py).

The database holds "enc:<token>" plus a last-four mask; the ORM opens it on
load, so the People record, Pay & Benefits and the contractor invoice answer
exactly as before. A legacy plain value still reads; the startup pass seals
it once and is idempotent.

Run with: python -m pytest test_pii_sealed.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from sqlalchemy import text  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
import pii_backfill  # noqa: E402
import sealed_types  # noqa: E402

ACCOUNT, ROUTING, SSN, PAN = "123456789012", "021000021", "123-45-6789", "ABCDE1234F"


def _raw(db, eid):
    import json
    r = db.execute(text("SELECT personal, bank, compliance FROM nexus_employees WHERE id = :i"), {"i": eid}).one()
    return [json.loads(v) if isinstance(v, str) else v for v in r]


class PiiSealed(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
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
        self.db.query(models.NexusEmployee).execution_options(include_deleted=True).delete()
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == pii_backfill.MARK).delete()
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _person(self, eid="e1", **kw):
        row = models.NexusEmployee(
            id=eid, first_name="Ana", last_name="Diaz", work_email=f"{eid}@greensglobal.com",
            personal={"nationalId": SSN, "dob": "1990-01-31", "emergency": {"name": "Bo"}},
            bank=[{"holder": "Ana Diaz", "number": ACCOUNT, "routingOrIfsc": ROUTING, "type": "checking"}],
            compliance={"pan": PAN, "expiryDate": "2027-01-01"}, **kw)
        self.db.add(row)
        self.db.commit()
        return row

    def test_stored_sealed_with_a_mask_and_read_back_plain(self):
        self._person()
        personal, bank, compliance = _raw(self.db, "e1")
        for v in (personal["nationalId"], bank[0]["number"], bank[0]["routingOrIfsc"], compliance["pan"]):
            self.assertTrue(v.startswith("enc:"), v)
        blob = str((personal, bank, compliance))
        for plain in (ACCOUNT, ROUTING, SSN, PAN):
            self.assertNotIn(plain, blob)
        self.assertEqual((personal["nationalIdLast4"], bank[0]["numberLast4"], bank[0]["routingOrIfscLast4"],
                          compliance["panLast4"]), ("6789", "9012", "0021", "234F"))
        self.assertEqual(personal["dob"], "1990-01-31")           # the rest of the JSON stays plain
        self.db.expire_all()
        e = self.db.get(models.NexusEmployee, "e1")
        # exactly what was saved - no mask keys in what a reader gets
        self.assertEqual(e.personal, {"nationalId": SSN, "dob": "1990-01-31", "emergency": {"name": "Bo"}})
        self.assertEqual(e.bank, [{"holder": "Ana Diaz", "number": ACCOUNT, "routingOrIfsc": ROUTING,
                                   "type": "checking"}])
        self.assertEqual(e.compliance, {"pan": PAN, "expiryDate": "2027-01-01"})

    def test_cleared_value_drops_its_mask(self):
        e = self._person()
        e.personal = {**e.personal, "nationalId": ""}
        self.db.commit()
        personal = _raw(self.db, "e1")[0]
        self.assertEqual(personal["nationalId"], "")
        self.assertNotIn("nationalIdLast4", personal)

    def test_short_value_has_no_mask(self):
        self.assertEqual(sealed_types.last4("1234"), "")
        self.assertEqual(sealed_types.last4("XXXX 9012"), "9012")

    def test_value_that_does_not_open_is_kept_never_blanked(self):
        self._person()
        self.db.execute(text("UPDATE nexus_employees SET compliance = :c WHERE id = 'e1'"),
                        {"c": '{"pan": "enc:not-a-token", "panLast4": "234F"}'})
        self.db.commit()
        self.db.expire_all()
        e = self.db.get(models.NexusEmployee, "e1")
        self.assertEqual(e.compliance["pan"], "enc:not-a-token")
        e.compliance = {**e.compliance, "expiryDate": "2028-01-01"}   # a later save keeps it
        self.db.commit()
        self.assertEqual(_raw(self.db, "e1")[2], {"pan": "enc:not-a-token", "panLast4": "234F",
                                                  "expiryDate": "2028-01-01"})

    def _legacy(self, eid):
        self.db.execute(text(
            "INSERT INTO nexus_employees (id, first_name, last_name, work_email, personal, bank, compliance, "
            "deleted_at) VALUES (:i, 'Old', 'Row', :m, :p, :b, :c, :d)"),
            {"i": eid, "m": f"{eid}@greensglobal.com", "p": '{"nationalId": "%s"}' % SSN,
             "b": '[{"number": "%s", "routingOrIfsc": "%s"}]' % (ACCOUNT, ROUTING), "c": '{"pan": "%s"}' % PAN,
             "d": "2026-01-01T00:00:00" if eid == "gone" else ""})
        self.db.commit()

    def test_legacy_plain_reads_and_the_backfill_seals_it_once(self):
        self._legacy("old")
        self._legacy("gone")                                  # a removed person is sealed too
        e = self.db.get(models.NexusEmployee, "old")
        self.assertEqual((e.personal["nationalId"], e.bank[0]["number"], e.compliance["pan"]), (SSN, ACCOUNT, PAN))
        self.db.expire_all()
        res = pii_backfill.apply_once(self.db)
        self.assertEqual(res, {"sealed": 2, "failed": 0})
        for eid in ("old", "gone"):
            personal, bank, compliance = _raw(self.db, eid)
            self.assertTrue(personal["nationalId"].startswith("enc:"))
            self.assertTrue(bank[0]["number"].startswith("enc:") and bank[0]["routingOrIfsc"].startswith("enc:"))
            self.assertTrue(compliance["pan"].startswith("enc:"))
        before = _raw(self.db, "old")
        self.assertIsNone(pii_backfill.apply_once(self.db))   # the mark: never again
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == pii_backfill.MARK).delete()
        self.db.commit()
        self.assertEqual(pii_backfill.apply_once(self.db), {"sealed": 0, "failed": 0})   # idempotent
        self.assertEqual(_raw(self.db, "old"), before)
        self.db.expire_all()
        e = self.db.get(models.NexusEmployee, "old")
        self.assertEqual((e.personal["nationalId"], e.bank[0]["routingOrIfsc"], e.compliance["pan"]),
                         (SSN, ROUTING, PAN))

    def test_backfill_leaves_a_row_it_cannot_seal(self):
        self._legacy("old")
        import secret_box
        orig = secret_box.encrypt
        secret_box.encrypt = lambda v: (_ for _ in ()).throw(RuntimeError("no key"))
        try:
            res = pii_backfill.apply_once(self.db)
        finally:
            secret_box.encrypt = orig
        self.assertEqual(res, {"sealed": 0, "failed": 1})
        self.assertEqual(_raw(self.db, "old")[2], {"pan": PAN})   # untouched
        self.assertIsNone(self.db.get(models.NexusSetting, pii_backfill.MARK))   # tried again next boot

    def test_contractor_invoice_snapshot_still_prints_the_account(self):
        from routers import contractor_invoices as ci
        import inspect
        src = inspect.getsource(ci)
        self.assertIn('bank.get("number"', src)   # the invoice reads the ORM value, which is opened
        e = self._person(eid="c1", employment_type="contractor")
        self.db.expire_all()
        e = self.db.get(models.NexusEmployee, "c1")
        bank = (e.bank or [{}])[0]
        self.assertEqual((bank["number"], bank["routingOrIfsc"], e.compliance["pan"]), (ACCOUNT, ROUTING, PAN))


if __name__ == "__main__":
    unittest.main()
