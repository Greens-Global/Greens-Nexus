"""Loan terms moved once to where they belong (Neil, 12/28/2026).

    python -m pytest test_loan_terms_seed.py -q
"""
import json
import unittest

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import loan_terms_seed as seed
import models


def who(burn_off, name="Asha Greene"):
    return {"name": name, "kind": "full", "amount": None, "burnOff": burn_off}


class TestLoanTermsSeed(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        for t in (models.AccountingLoanSetting, models.AuditLog, models.NexusSetting):
            t.__table__.create(engine)
        self.db = sessionmaker(bind=engine, autoflush=False)()

    def tearDown(self):
        self.db.close()

    def add(self, loan_id, **kw):
        self.db.add(models.AccountingLoanSetting(loan_id=loan_id, entity_code="1", **{"loan_type": "term", **kw}))
        self.db.commit()

    def row(self, loan_id):
        return self.db.get(models.AccountingLoanSetting, loan_id)

    def test_every_text_on_production_is_read(self):
        got = {t: seed.penalty_from(t) for t in ("No Prepayment Penalty", "Prepayment Penalty by Swap", "3% Year 1, 2% Year 2, 1% Year 3.",
                                                 "2% year 1, 1% year 2.", "2% year 1, 1% year 2. No Prepayment penalty thereafter")}
        self.assertEqual([(p["kind"], p["steps"], p["starts"]) for p in got.values()],
                         [("none", [], ""), ("swap", [], ""), ("step_down", [3.0, 2.0, 1.0], ""), ("step_down", [2.0, 1.0], ""), ("step_down", [2.0, 1.0], "")])
        self.assertEqual(got["Prepayment Penalty by Swap"]["terms"], "Prepayment Penalty by Swap")
        for t in ("", None, "Falls away at 1.25x DSCR", "3% Year 1"):
            self.assertIsNone(seed.penalty_from(t))

    def test_it_moves_what_is_known_and_leaves_the_rest(self):
        self.add("A", guarantors=[who("3% Year 1, 2% Year 2, 1% Year 3."), who("Falls away at year five", "Trust")])
        self.add("B", guarantors=[who("Falls away at 1.25x DSCR")])
        self.add("C", guarantors=[who("No Prepayment Penalty")], prepayment={"kind": "flat", "percent": 1})     # recorded by a person since
        self.add("D", guarantors=None, original_principal=1800000)
        self.add(seed.LINE_OF_CREDIT, guarantors=[who("")], original_principal=1800000)
        self.assertEqual(seed.apply_once(self.db), {"penalties": ["A"], "lines": [seed.LINE_OF_CREDIT]})
        self.db.expire_all()
        a = self.row("A")
        self.assertEqual((a.prepayment["steps"], a.prepayment["terms"]), ([3.0, 2.0, 1.0], "3% Year 1, 2% Year 2, 1% Year 3."))
        self.assertEqual(a.guarantors, [who(""), who("Falls away at year five", "Trust")])
        self.assertEqual((self.row("B").guarantors, self.row("B").prepayment), ([who("Falls away at 1.25x DSCR")], None))
        self.assertEqual((self.row("C").guarantors, self.row("C").prepayment["kind"]), ([who("No Prepayment Penalty")], "flat"))
        self.assertEqual((self.row("D").loan_type, self.row("D").original_principal), ("term", 1800000))
        line = self.row(seed.LINE_OF_CREDIT)
        self.assertEqual((line.loan_type, line.credit_limit, line.original_principal), ("line_of_credit", 1800000, None))
        logs = {x.resource_id: json.loads(x.details) for x in self.db.query(models.AuditLog).all()}
        self.assertEqual(set(logs), {"A", seed.LINE_OF_CREDIT})
        self.assertEqual(logs["A"]["before"]["guarantors"][0]["burnOff"], "3% Year 1, 2% Year 2, 1% Year 3.")

    def test_it_runs_once(self):
        self.assertEqual(seed.apply_once(self.db), {"penalties": [], "lines": []})
        self.add("A", guarantors=[who("No Prepayment Penalty")])
        self.assertIsNone(seed.apply_once(self.db))
        self.assertIsNone(self.row("A").prepayment)

    def test_a_line_someone_changed_is_left_alone(self):
        self.add(seed.LINE_OF_CREDIT, original_principal=2000000)
        self.assertEqual(seed.apply_once(self.db)["lines"], [])
        self.assertEqual(self.row(seed.LINE_OF_CREDIT).loan_type, "term")


if __name__ == "__main__":
    unittest.main()
