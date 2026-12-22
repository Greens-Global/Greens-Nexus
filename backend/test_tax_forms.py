"""Accounting > Tax Returns: the forms (Neil, 12/22/2026) - as tests. Each form
is one data file (frontend/src/components/accounting/tax/forms/*.json); the API
keeps the lines it may store in tax_forms.py. These tests hold the two together,
check each file is a well-formed form, and pin the line numbers of the 2025
forms the filed returns use.

    python -m pytest test_tax_forms.py -q      (one file per process)
"""
import json
import pathlib
import re
import unittest

import tax_forms
import tax_profile_seed
from routers import accounting_tax_lines

DIR = pathlib.Path(__file__).resolve().parent.parent / "frontend" / "src" / "components" / "accounting" / "tax" / "forms"
FILES = {"form_1065", "form_1120s", "form_1120", "ca_568"}
SPECIAL = {"@net", "@half", "@income", "@llcfee", "@llctax"}


def load(name):
    return json.loads((DIR / f"{name}.json").read_text(encoding="utf-8"))


def lines(form):
    return [(s, line) for s in form["sections"] for line in s["lines"]]


class TaxFormFiles(unittest.TestCase):
    def test_the_api_stores_exactly_the_lines_an_account_can_go_on(self):
        self.assertEqual({p.stem for p in DIR.glob("*.json")}, FILES)
        self.assertEqual(set(tax_forms.FORMS), FILES)
        for name in FILES:
            with self.subTest(form=name):
                own = {line["id"] for s, line in lines(load(name)) if "sign" in line and s.get("basis") != "bs"}
                self.assertEqual(own | {"skip"}, tax_forms.FORMS[name])
        self.assertIs(accounting_tax_lines.FORMS, tax_forms.FORMS)

    def test_each_file_is_a_well_formed_form(self):
        for name in FILES:
            form = load(name)
            with self.subTest(form=name):
                self.assertEqual((form["form"], form["taxYear"]), (name, 2025))
                ids = [line["id"] for _, line in lines(form)]
                self.assertEqual(len(ids), len(set(ids)), "a line id twice")
                for section, line in lines(form):
                    self.assertEqual(("sign" in line) + ("calc" in line), 1, line["id"])
                    self.assertTrue(line["label"] and "—" not in line["label"] and line["num"], line["id"])
                    re.compile(line.get("find", ""))
                    for tok in line.get("calc", []):
                        t = tok.lstrip("-")
                        self.assertTrue(t in ids or t in SPECIAL, f"{line['id']}: unknown {tok}")

    def test_the_december_2025_form_8825_and_the_2025_schedule_k(self):
        """The drafts used the old numbers; these are the ones on the filed 2025 returns."""
        num = {line["id"]: line["num"] for _, line in lines(load("form_1065"))}
        self.assertEqual([num[i] for i in ("r2a", "r8", "r9", "r10", "r11", "r17", "r20a", "r23")], ["2a", "8", "9", "10", "11", "17", "20a", "23"])
        label = {line["id"]: line["label"] for _, line in lines(load("form_1065"))}
        self.assertEqual((label["r8"], label["r10"], label["r11"]), ("Interest", "Real estate taxes", "Repairs"))
        self.assertEqual([num[i] for i in ("k4c", "k13a", "k13c", "k13e", "p21", "p23")], ["4c", "13a", "13c", "13e", "21", "23"])

    def test_the_seed_names_real_forms_and_never_overlaps(self):
        for code, (form, book, activity, state, end) in tax_profile_seed.FILED.items():
            with self.subTest(entity=code):
                self.assertIn(form, tax_forms.FORMS)
                self.assertIn(book, tax_forms.BOOKS)
                self.assertEqual(bool(activity), form == "form_1065")
                self.assertRegex(end or "12-31", r"^\d\d-\d\d$")
                self.assertTrue(not state or len(state) == 2)
        groups = [set(tax_profile_seed.FILED), set(tax_profile_seed.PEOPLE), set(tax_profile_seed.NO_US_RETURN)]
        self.assertEqual(sum(map(len, groups)), len(set().union(*groups)))


if __name__ == "__main__":
    unittest.main()
