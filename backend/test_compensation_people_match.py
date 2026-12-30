"""Compensation: who a ledger employee is, and overtime as its own line
(Teams "Nexus - Accounting", 11/05/2026).

Intacct's E-0047 (Nishita Shah) carried Charmi's work email, so the employee
code sync gave Charmi the code and the report showed Nishita's pay under
Charmi's name and photo. A code whose People name is somebody else is not
trusted; a person whose People record has no code is found by an exact,
unique name.

Run alone: python -m pytest test_compensation_people_match.py
"""
import unittest

from routers.accounting_compensation import build_report, comp_line, left_on, match_person, with_totals


def _people():
    charmi = {"name": "Charmi Desai", "email": "charmi@x.com", "active": True}
    amy = {"name": "Amy Lee", "email": "amy@x.com", "active": False}
    return {"E-0047": charmi, "__by_name__": {"amy lee": [amy], "sam roe": [{"name": "Sam Roe"}, {"name": "Sam Roe"}]}}


class MatchPersonTests(unittest.TestCase):
    def test_code_naming_somebody_else_is_not_trusted(self):
        got = match_person(_people(), "E-0047", "E-0047--Nishita Shah")
        self.assertEqual(got, {"mismatch": "Charmi Desai"})

    def test_code_with_the_same_person_is_used(self):
        self.assertEqual(match_person(_people(), "E-0047", "Desai, Charmi")["email"], "charmi@x.com")
        self.assertEqual(match_person(_people(), "E-0047", "")["email"], "charmi@x.com")

    def test_no_code_falls_back_to_a_unique_name(self):
        self.assertEqual(match_person(_people(), "E-0099", "E-0099--Amy Lee")["email"], "amy@x.com")
        self.assertEqual(match_person(_people(), "E-0098", "Sam Roe"), {})   # two Sam Roes: no guess
        self.assertEqual(match_person(_people(), "E-0097", "Nobody Here"), {})

    def test_a_rehire_is_one_email_two_people_with_a_name_are_no_guess(self):
        """The 12/17/2026 review: two People rows with one name are one person
        only when they carry one work email (a rehire) - then the one working
        here now. Two different people who share a name are no guess."""
        old = {"name": "John Smith", "email": "john@x.com", "active": False}
        new = {"name": "John Smith", "email": "john@x.com", "active": True}
        self.assertIs(match_person({"__by_name__": {"john smith": [old, new]}}, "E-0150", "John Smith"), new)
        other = {"name": "John Smith", "email": "jsmith@x.com", "active": True}
        self.assertEqual(match_person({"__by_name__": {"john smith": [old, other]}}, "E-0150", "John Smith"), {})
        self.assertEqual(match_person({"__by_name__": {"john smith": [{**old, "email": ""}, other]}}, "E-0150", "John Smith"), {})

    def test_report_row_says_why_and_keeps_the_ledger_name(self):
        data = {"rows": [{"bucket": "E-0047--Nishita Shah", "section": "expense", "account_no": "61904",
                          "title": "Salaries", "debit": 7700, "credit": 0}], "labels": {"E-0047--Nishita Shah": "Nishita Shah"}}
        rows = build_report([("cur", 2026, data)], {}, _people())
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "Nishita Shah")
        self.assertEqual(rows[0]["email"], "")
        self.assertEqual(rows[0]["nameMismatch"], "Charmi Desai")

    def test_inactive_flag_travels(self):
        data = {"rows": [{"bucket": "E-0099--Amy Lee", "section": "expense", "account_no": "61904",
                          "title": "Salaries", "debit": 100, "credit": 0}], "labels": {}}
        rows = build_report([("cur", 2026, data)], {}, _people())
        self.assertFalse(rows[0]["active"])


class LeftOnTests(unittest.TestCase):
    def test_the_newest_last_day_of_someone_who_left(self):
        log = [{"to": "offboarded", "effectiveDate": "2026-09-03"}, {"to": "onboarding", "effectiveDate": ""},
               {"to": "offboarded", "effectiveDate": "2024-02-01"}]
        self.assertEqual(left_on("offboarded", log), "2026-09-03")
        self.assertEqual(left_on("active", log), "", "a rehire works here")
        self.assertEqual(left_on("offboarded", None), "")
        self.assertEqual(left_on("offboarded", [{"to": "offboarded", "effectiveDate": "soon"}]), "")

    def test_it_travels_on_the_row(self):
        people = _people()
        people["__by_name__"]["amy lee"][0]["leftOn"] = "2026-09-03"
        data = {"rows": [{"bucket": "E-0099--Amy Lee", "section": "expense", "account_no": "61904",
                          "title": "Salaries", "debit": 100, "credit": 0}], "labels": {}}
        self.assertEqual(build_report([("cur", 2026, data)], {}, people)[0]["leftOn"], "2026-09-03")


class OvertimeLineTests(unittest.TestCase):
    def test_overtime_account_is_its_own_line(self):
        self.assertEqual(comp_line("expense", "61909", "Overtime"), "overtime")
        self.assertEqual(comp_line("expense", "", "Double Time Wages"), "overtime")
        self.assertEqual(comp_line("expense", "61904", "Salaries"), "payroll")

    def test_overtime_counts_in_payroll_and_net_pay(self):
        v = with_totals({"payroll": 1000, "overtime": 150})
        self.assertEqual(v["totalPayroll"], 1150)
        self.assertIsNone(v["netPay"], "payroll with no payroll journal behind it: Net Pay is not known (12/17/2026)")
        # Net Pay is the payroll journal's: the gross it paid, overtime included.
        v = with_totals({"payroll": 1000, "overtime": 150, "pjGross": 1150, "netPayBooked": 1150}, paycheck=True)
        self.assertEqual((v["netPay"], v["netPayGap"]), (1150, 0))


if __name__ == "__main__":
    unittest.main()
