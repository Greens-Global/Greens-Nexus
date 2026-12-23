"""Accounting > Tax Returns (Neil, 12/22/2026) - as tests: what a company files,
the CPA's numbers, notes and estimates, who may read and save them, and that a
Social Security number is never kept.

    python -m pytest test_accounting_tax_returns.py -q      (one file per process)
"""
import os
import unittest
import uuid

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient

import auth
import cache
import database
import main
import models
import tax_profile_seed
from routers import accounting

models.Base.metadata.create_all(bind=database.engine)

VIEWER = "viewer.taxreturn.test@greensglobal.com"
EDITOR = "editor.taxreturn.test@greensglobal.com"
LIMITED = "limited.taxreturn.test@greensglobal.com"    # editor, entity 15000 only
NOBODY = "nobody.taxreturn.test@greensglobal.com"
GROUP_V, GROUP_E = "grp-taxreturn-test-viewer", "grp-taxreturn-test-editor"
PEOPLE = (VIEWER, EDITOR, LIMITED)
ENTITIES = [{"code": "12000", "name": "Oak Example, Inc.", "parent_code": None}, {"code": "15000", "name": "Pine Example, LLC.", "parent_code": None}]
YEAR = 2025


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email


class TaxReturns(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._clean()
        db = database.SessionLocal()
        try:
            db.add(models.NexusGroup(id=GROUP_V, name="Tax Return Test Viewers", allowed_modules="accounting:viewer"))
            db.add(models.NexusGroup(id=GROUP_E, name="Tax Return Test Editors", allowed_modules="accounting:editor"))
            db.add(models.NexusGroupMember(group_id=GROUP_V, email=VIEWER))
            for e in (EDITOR, LIMITED):
                db.add(models.NexusGroupMember(group_id=GROUP_E, email=e))
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=LIMITED, module_id="accounting", scope_type="ledger", scope_id="15000"))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()

        async def fake_get(path, params):
            return {"ok": True, "entities": ENTITIES} if path.endswith("/reports/locations") else {"ok": True}
        self._get, accounting._acct_get = accounting._acct_get, fake_get
        self._base, self._key = accounting._ACCT_BASE, accounting._ACCT_KEY
        accounting._ACCT_BASE, accounting._ACCT_KEY = "http://accounting.invalid", "test-key"

    def tearDown(self):
        accounting._acct_get = self._get
        accounting._ACCT_BASE, accounting._ACCT_KEY = self._base, self._key
        self._clean()
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()

    def _clean(self):
        db = database.SessionLocal()
        try:
            for model, col, vals in ((models.NexusGroupMember, "group_id", (GROUP_V, GROUP_E)), (models.NexusGroup, "id", (GROUP_V, GROUP_E)), (models.NexusAccessScope, "email", PEOPLE),
                                     (models.AccountingTaxReturn, "entity", ("12000", "15000")), (models.AccountingTaxProfile, "entity", ("12000", "15000")), (models.AccountingTaxLine, "set_by", PEOPLE)):
                db.query(model).filter(getattr(model, col).in_(vals)).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _save(self, code="15000", year=YEAR, **body):
        return self.client.put(f"/accounting/tax-returns/{code}/{year}", json=body)

    def _read(self, year=YEAR):
        return self.client.get(f"/accounting/tax-returns?year={year}").json()

    def test_what_a_company_files(self):
        _as(EDITOR)
        r = self.client.put("/accounting/tax-returns/profiles/15000", json={"form": "form_1065", "book": "cash", "state": "ca"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual({k: r.json()[k] for k in ("form", "book", "activity", "state", "yearEnd", "by")},
                         {"form": "form_1065", "book": "cash", "activity": "rental", "state": "CA", "yearEnd": "", "by": EDITOR})
        r = self.client.put("/accounting/tax-returns/profiles/12000", json={"form": "form_1120", "activity": "rental", "yearEnd": "06-30"})
        self.assertEqual((r.json()["activity"], r.json()["yearEnd"]), ("", "06-30"))     # rent or business is the partnership's question only
        self.assertEqual({p["entity"] for p in self._read()["profiles"] if p["entity"] in ("12000", "15000")}, {"12000", "15000"})
        for bad in ({"form": "schedule_c"}, {"form": "form_1065", "book": "tax"}, {"form": "form_1065", "state": "California"}, {"form": "form_1120", "yearEnd": "06-15"}):
            self.assertEqual(self.client.put("/accounting/tax-returns/profiles/15000", json=bad).status_code, 400, bad)

    def test_the_cpas_numbers_notes_and_estimates_are_separate_saves(self):
        _as(EDITOR)
        r = self._save(form="form_1065", cpa={"r2a": 1250000, "r23": -96410, "l14:open": 4300000, "r5": None}, source="2025 return.pdf", snapshot={"41101": 1250000})
        self.assertEqual(r.status_code, 200, r.text)
        got = r.json()
        self.assertEqual(got["cpa"], {"r2a": 1250000.0, "r23": -96410.0, "l14:open": 4300000.0})
        self.assertEqual((got["source"], got["cpaBy"], got["rev"]), ("2025 return.pdf", EDITOR, 1))
        self.assertEqual(self._save(note={"key": "guaranteed", "text": "Asked the CPA 12/22", "done": False}).json()["notes"]["guaranteed"]["text"], "Asked the CPA 12/22")
        r = self._save(rev=2, estimates={"r14": 31000})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["estimates"], r.json()["cpa"]["r2a"], r.json()["notes"]["guaranteed"]["by"]), ({"r14": 31000.0}, 1250000.0, EDITOR))
        # An old copy never overwrites the numbers; a note is its own thing.
        self.assertEqual(self._save(rev=1, form="form_1065", cpa={"r2a": 1}).status_code, 409)
        self.assertEqual(self._save(rev=0, note={"key": "loan-costs", "done": True}).status_code, 200)
        # An empty note goes away, and so does the CPA's return.
        self.assertNotIn("guaranteed", self._save(note={"key": "guaranteed"}).json()["notes"])
        gone = self._save(rev=5, cpa={}).json()
        self.assertEqual((gone["cpa"], gone["source"], gone["snapshot"]), ({}, "", {}))
        # Next year's projection reads this year's return beside it.
        self.assertEqual([x["year"] for x in self._read(2026)["before"] if x["entity"] == "15000"], [2025])

    def test_a_social_security_number_is_never_kept(self):
        _as(EDITOR)
        self.assertEqual(self._save(note={"key": "guaranteed", "text": "K-1 for 123-45-6789"}).status_code, 400)
        self.assertEqual(self._save(form="form_1065", cpa={"r2a": 1}, source="K1 123-45-6789.pdf").status_code, 400)
        self.assertEqual([r for r in self._read()["returns"] if r["entity"] == "15000"], [])

    def test_only_plain_numbers_on_real_lines(self):
        _as(EDITOR)
        for bad in ({"r2a": "1,000"}, {"r2a": True}, {"r2a": 1e15}, {"../x": 1}, {"R2A": 1}):
            self.assertEqual(self._save(form="form_1065", cpa=bad).status_code, 400, bad)
        self.assertEqual(self._save(form="", cpa={"r2a": 1}).status_code, 400)
        self.assertEqual(self._save(year=1999, cpa={}).status_code, 400)

    def test_who_reads_and_who_saves(self):
        _as(EDITOR)
        self._save(code="12000", form="form_1120s", cpa={"s22": 5})
        self._save(code="15000", form="form_1065", cpa={"r23": 5})
        _as(VIEWER)
        self.assertEqual({r["entity"] for r in self._read()["returns"]} & {"12000", "15000"}, {"12000", "15000"})
        self.assertEqual(self._save(note={"key": "net", "text": "x"}).status_code, 403)
        self.assertEqual(self.client.put("/accounting/tax-returns/profiles/15000", json={"form": "none"}).status_code, 403)
        _as(LIMITED)
        self.assertEqual({r["entity"] for r in self._read()["returns"]} & {"12000", "15000"}, {"15000"})
        self.assertEqual(self._save(code="12000", note={"key": "net", "text": "x"}).status_code, 403)
        self.assertEqual(self._save(code="15000", note={"key": "net", "text": "x"}).status_code, 200)
        _as(NOBODY)
        self.assertIn(self.client.get(f"/accounting/tax-returns?year={YEAR}").status_code, (401, 403))

    def test_the_seed_runs_once_and_never_over_a_person(self):
        db = database.SessionLocal()
        try:
            db.query(models.NexusSetting).filter(models.NexusSetting.key == tax_profile_seed.MARK).delete()
            db.query(models.AccountingTaxProfile).delete()
            db.add(models.AccountingTaxProfile(entity="12000", form="form_1120", book="cash", set_by=EDITOR))
            db.commit()
            made = tax_profile_seed.apply_once(db)["made"]
            self.assertEqual(made, len(tax_profile_seed.FILED) + len(tax_profile_seed.PEOPLE) + len(tax_profile_seed.NO_US_RETURN) - 1)
            self.assertEqual(db.get(models.AccountingTaxProfile, "12000").form, "form_1120")
            self.assertEqual((db.get(models.AccountingTaxProfile, "15000").book, db.get(models.AccountingTaxProfile, "56000").year_end), ("cash", "06-30"))
            self.assertIsNone(tax_profile_seed.apply_once(db))
            # What Neil confirmed the next day fills only what is still blank, once.
            db.get(models.AccountingTaxProfile, "64000").book = "accrual"
            db.commit()
            self.assertEqual(tax_profile_seed.apply_confirmed_once(db)["filled"], len(tax_profile_seed.CONFIRMED) - 1 + len(tax_profile_seed.ON_PAGE_1))
            row = db.get(models.AccountingTaxProfile, "56000")
            self.assertEqual((row.form, row.book, row.year_end), ("form_1120", "cash", "06-30"))
            self.assertEqual(db.get(models.AccountingTaxProfile, "64000").book, "accrual")
            self.assertEqual(db.get(models.AccountingTaxProfile, "71000").activity, "rental")
            self.assertEqual(db.get(models.AccountingTaxProfile, "78000").activity, "business")
            self.assertIsNone(tax_profile_seed.apply_confirmed_once(db))
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
