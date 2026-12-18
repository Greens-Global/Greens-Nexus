"""Personal Financial Statements: every ledger account is counted once
(Neil, 12/17/2026: "there is a personal residence that has a loan, so the
loan was entered on the asset side and ALSO on the liabilities side. That's
dumb / fix it ... build around it so these things can't happen again").

A property's loan is counted in total liabilities from the property. The same
ledger account entered again as a liability line is refused when saved, skipped
when added from the ledger, and - for a line saved before the rule - left out
of the totals and listed as counted with the property.

    python -m pytest test_pfs_counted_once.py
"""
import uuid
import unittest

import database
import models
from routers import pfs
import test_pfs
from test_pfs import EDITOR, _as

AS_OF = "2026-09-28"
# Entity 70000 (test_pfs.BOOKS): Building - Escondido 15200 = 1,600,000;
# Mortgage - Escondido - F&M 25100 owes 1,200,000; Line of Credit 24000 owes 50,000.
HOME = {"section": "real_estate", "category": "domestic_residential", "label": "31850 Paseo Navarra", "source": "ledger",
        "ledgerEntity": "70000", "ledgerAccounts": ["15200"], "details": {"loan": {"source": "ledger", "entity": "70000", "accounts": ["25100"]}}}
LOAN = {"section": "liability", "category": "residential_loan", "label": "BMO - 31850 Paseo Navarra", "source": "ledger",
        "ledgerEntity": "70000", "ledgerAccounts": ["25100"]}


class CountedOnceTests(test_pfs.PfsTests):
    def _statement(self, pid):
        r = self.client.get(f"/pfs/profiles/{pid}/statement?asof={AS_OF}")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _old_line(self, pid, **body):
        """A line saved before the rule: written straight to the table."""
        fields = pfs._clean_line(pfs.LineBody(**body))
        db = database.SessionLocal()
        try:
            row = models.PfsLine(id=str(uuid.uuid4()), profile_id=pid, updated_by=EDITOR, updated_at=pfs._now(), **fields)
            db.add(row)
            db.commit()
            return row.id
        finally:
            db.close()

    def test_a_propertys_loan_cannot_be_entered_again_as_a_liability(self):
        pid = self._profile()["id"]
        self._line(pid, **HOME)
        r = self.client.post(f"/pfs/profiles/{pid}/lines", json=LOAN)
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("already the loan on 31850 Paseo Navarra", r.json()["detail"])
        st = self._statement(pid)
        # The loan is in total liabilities once - from the property.
        self.assertEqual(st["summary"]["liabilities"], [{"label": "Real Estate Loans", "amount": 1200000.0}])
        self.assertEqual(st["totals"], {"assets": 1600000.0, "liabilities": 1200000.0, "netWorth": 400000.0})
        self.assertEqual(st["countedElsewhere"], [])
        # Another account of the same entity is fine.
        self._line(pid, **{**LOAN, "category": "loc", "label": "Chase Line of Credit", "ledgerAccounts": ["24000"]})

    def test_a_line_saved_before_the_rule_is_counted_once(self):
        """Neil and Archana's file: the liability line was there first."""
        pid = self._profile()["id"]
        dup = self._old_line(pid, **LOAN)
        self._line(pid, **HOME)        # the property takes its own loan, though a liability line reads it
        st = self._statement(pid)
        self.assertEqual(st["liabilities"], [])
        self.assertEqual(st["totals"], {"assets": 1600000.0, "liabilities": 1200000.0, "netWorth": 400000.0})
        self.assertEqual(st["condition"]["totals"]["liabilities"], 1200000.0)
        [row] = st["countedElsewhere"]
        self.assertEqual((row["id"], row["category"], row["adjusted"]), (dup, "residential_loan", 0.0))
        self.assertEqual([c["words"] for c in row["countedWith"]], ["the loan on 31850 Paseo Navarra"])
        self.assertEqual(row["parts"][0]["countedWith"]["label"], "31850 Paseo Navarra")
        self.assertEqual((row["parts"][0]["amount"], row["parts"][0]["balance"]), (0.0, 1200000.0))
        # It can still be renamed (its accounts did not change) and removed.
        _as(EDITOR)
        r = self.client.put(f"/pfs/profiles/{pid}/lines/{dup}", json={**LOAN, "label": "BMO (duplicate)"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.client.delete(f"/pfs/profiles/{pid}/lines/{dup}").status_code, 204)

    def test_adding_from_the_ledger_skips_a_propertys_loan(self):
        pid = self._profile()["id"]
        self._line(pid, **HOME)
        r = self.client.post(f"/pfs/profiles/{pid}/lines/bulk", json={
            "section": "liability", "category": "other_liability", "entity": "70000", "ownershipPct": 100,
            "accounts": [{"code": "25100", "label": "Mortgage - Escondido - F&M", "category": "residential_loan"},
                         {"code": "24000", "label": "Line of Credit - Chase", "category": "loc"}]})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual([l["ledgerAccounts"] for l in r.json()["lines"]], [["24000"]])
        self.assertEqual(r.json()["skipped"], [{"code": "25100", "label": "Mortgage - Escondido - F&M", "countedAs": "the loan on 31850 Paseo Navarra"}])
        self.assertEqual(self._statement(pid)["totals"]["liabilities"], 1250000.0)

    def test_a_property_never_takes_another_propertys_accounts(self):
        pid = self._profile()["id"]
        self._line(pid, **HOME)
        r = self.client.post(f"/pfs/profiles/{pid}/lines", json={**HOME, "label": "Second Home", "ledgerAccounts": ["15100"]})
        self.assertEqual(r.status_code, 409, r.text)      # its loan is the first home's
        r = self.client.post(f"/pfs/profiles/{pid}/lines", json={**HOME, "label": "Copy", "details": {"loan": {"source": "manual", "value": 0}}})
        self.assertEqual(r.status_code, 409, r.text)      # its value is the first home's

    def test_an_asset_line_never_counts_a_propertys_value_again(self):
        pid = self._profile()["id"]
        self._line(pid, **HOME)
        r = self.client.post(f"/pfs/profiles/{pid}/lines", json={"section": "asset", "category": "other_holding", "label": "Building",
                                                                 "source": "ledger", "ledgerEntity": "70000", "ledgerAccounts": ["15200"]})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("market value of 31850 Paseo Navarra", r.json()["detail"])

    def test_part_of_a_line_counted_elsewhere(self):
        pid = self._profile()["id"]
        both = self._old_line(pid, **{**LOAN, "label": "Escondido Debt", "category": "business_loan", "ledgerAccounts": ["25100", "24000"]})
        self._line(pid, **HOME)
        st = self._statement(pid)
        [g] = st["liabilities"]
        [row] = g["rows"]
        self.assertEqual((row["id"], row["balance"], row["adjusted"]), (both, 50000.0, 50000.0))   # the line of credit alone
        self.assertEqual([c["label"] for c in row["countedWith"]], ["31850 Paseo Navarra"])
        self.assertEqual(st["countedElsewhere"], [])
        self.assertEqual(st["totals"]["liabilities"], 1250000.0)

    def test_a_loan_kept_by_hand_with_the_propertys_name_is_said(self):
        pid = self._profile()["id"]
        self._line(pid, section="real_estate", category="domestic_residential", label="31850 Paseo Navarra", manualValue=2_000_000,
                   details={"loan": {"source": "manual", "value": 900000}})
        self._line(pid, section="liability", category="residential_loan", label="BMO - 31850 Paseo Navarra", manualValue=900000)
        st = self._statement(pid)
        self.assertEqual(len(st["warnings"]), 1)
        self.assertIn("looks like the loan on 31850 Paseo Navarra", st["warnings"][0])
        # Said, not decided: a second loan on one house is real.
        self.assertEqual(st["totals"]["liabilities"], 1800000.0)


# The parent's own tests run in test_pfs.py.
for _name in [n for n in dir(test_pfs.PfsTests) if n.startswith("test_")]:
    setattr(CountedOnceTests, _name, None)

if __name__ == "__main__":
    unittest.main()
