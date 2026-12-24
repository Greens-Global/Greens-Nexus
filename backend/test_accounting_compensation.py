"""Accounting > Reporting > Employee Compensation (Neil, 10/15; rebuilt from
the ledger after the 10/27 call with Charmi, items 11-17): Time Clock hours
per person, the ledger's compensation lines per employee (Intacct's Employee
Compensation Report - Valinda Cranfill's 2026 figures from Charmi's screen),
workers' comp from the rate in force each year, the drill-down lines, and the
gate (Full level on Accounting, no entity limit).

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_accounting_compensation.py -q
"""
import asyncio
import os
import tempfile
import unittest
import uuid
from datetime import date

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import accounting_assumptions as A  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import accounting, accounting_allocations, accounting_compensation  # noqa: E402
from routers.accounting_compensation import (as_years, build_report, by_period, by_vendor, comp_line, comp_part, employee_code, ledger_people,  # noqa: E402
                                              like_for_like, month_end, month_list, move_memo_bonuses, paycheck_people, rate_in_force,
                                              summarize, with_totals, year_slices)

models.Base.metadata.create_all(bind=database.engine)

FULL = "full.comp.test@greensglobal.com"        # accounting:full
VIEWER = "viewer.comp.test@greensglobal.com"    # accounting:viewer - not enough
LIMITED = "limited.comp.test@greensglobal.com"  # accounting:full but limited to one entity
NOBODY = "nobody.comp.test@greensglobal.com"
ADMIN = "admin.comp.test@greensglobal.com"      # Super Administrator (owner) role, no group
WALLED = "walled.comp.test@greensglobal.com"    # Administrator role, no entities set (walled, 11/02/2026)
GROUP_F, GROUP_V = "grp-comp-test-full", "grp-comp-test-viewer"
VALINDA, ENTITY = "emp-comp-test-valinda", "ent-comp-test-oversite"

PEOPLE = [
    {"email": "pat@x.com", "name": "Pat Hourly", "payType": "hourly", "company": "c1", "companyName": "Greens Global", "department": "Maintenance", "employeeId": "GG-001", "currency": "USD"},
    {"email": "sal@x.com", "name": "Sal Fixed", "payType": "fixed", "company": "c2", "companyName": "Greens India", "department": "Accounts", "employeeId": "GI-001", "currency": "INR"},
    {"email": "none@x.com", "name": "No Hours", "payType": "hourly", "company": "c1", "companyName": "Greens Global", "department": "", "employeeId": "", "currency": "USD"},
]


def cards(month):
    sep = month == "2026-09"
    return {
        "pat@x.com": {"rate": 25.0 if sep else 26.0, "totals": {"regMin": 4800, "otMin": 120, "dtMin": 30, "sickMin": 480, "vacationMin": 0, "personalMin": 600, "totalPay": 2500.0}},
        "sal@x.com": {"currency": "INR", "monthlySalary": 90000, "totals": {"regMin": 9000, "otMin": 60, "dtMin": 0, "sickMin": 0, "vacationMin": 540, "personalMin": 0, "totalPay": 88000.0}},
        "none@x.com": {"rate": 20, "totals": {"totalPay": 0}},
    }


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email


class MathTests(unittest.TestCase):
    def test_months(self):
        self.assertEqual(month_list("2025-11", "2026-02"), ["2025-11", "2025-12", "2026-01", "2026-02"])
        self.assertEqual(month_end("2028-02"), "2028-02-29")
        with self.assertRaises(HTTPException):
            month_list("2025-01", "2026-02")   # 14 months
        with self.assertRaises(HTTPException):
            month_list("2026-03", "2026-02")
        with self.assertRaises(HTTPException):
            month_list("2026-13", "2026-12")

    def test_summarize_adds_months_and_keeps_currencies_apart(self):
        out = summarize([(m, PEOPLE, cards(m)) for m in ("2026-09", "2026-10")], {"pat@x.com": "Technician"})
        names = [p["name"] for p in out["people"]]
        self.assertEqual(names, ["Pat Hourly", "Sal Fixed"], "nobody with no wages and no hours")
        pat, sal = out["people"]
        self.assertEqual((pat["title"], pat["payType"], pat["rate"], pat["rateChanged"]), ("Technician", "hourly", 26.0, True))
        self.assertEqual((pat["regMin"], pat["otMin"], pat["dtMin"], pat["overtimeMin"], pat["sickMin"], pat["wages"]), (9600, 240, 60, 300, 960, 5000.0))
        self.assertEqual((sal["payType"], sal["rate"], sal["currency"]), ("salary", 90000.0, "INR"))
        self.assertEqual((sal["regMin"], sal["otMin"]), (18120, 0), "a salaried person's worked time is all regular")
        self.assertEqual([(g["label"], g["currency"], g["wages"]) for g in out["totals"]], [("Total", "INR", 176000.0), ("Total", "USD", 5000.0)])
        self.assertEqual([g["label"] for g in out["byCompany"]], ["Greens Global", "Greens India"])
        self.assertEqual([g["label"] for g in out["byDepartment"]], ["Accounts", "Maintenance"])

    def test_no_personal_hours(self):
        """10/27 item 15: "we don't do personal hours. Either it is sick or vacation." """
        out = summarize([("2026-09", PEOPLE, cards("2026-09"))], {})
        pat = out["people"][0]
        self.assertNotIn("personalMin", pat)
        self.assertEqual(pat["leaveMin"], 480, "sick + vacation only")
        self.assertNotIn("personalMin", out["totals"][0])


# Valinda Cranfill (E-0084), 2026, as Charmi's Intacct Employee Compensation
# Report shows it (10/27 call, change-11-a / change-13-a): Bonus 850.00,
# Salaried Payroll 52,123.06, 401(k) (Company) 2,520.31, Health Insurance
# (Company) 3,249.75, FUTA 42.00, Medicare 665.40, Social Security 2,845.15,
# SUTA 217.00, CA ETT 7.00, Other Benefits 1,087.16 (the 20.00 Pala Vista Gas
# on the MCD Ramp Card among them, change-12-a), Health Insurance (Employee)
# 5,854.22 and the taxes withheld. Accounts are the payroll file's (61908 Bonus,
# 61910 Salary ...); 61950 and 63410 are made up to show the title rules.
def valinda_rows(bucket="E-0084"):
    def row(acct, title, section, debit=0.0, credit=0.0, b=bucket):
        return {"bucket": b, "section": section, "account_no": acct, "title": title, "debit": debit, "credit": credit}
    return [
        row("61908", "Bonus", "expense", 850.00),
        row("61910", "Salary", "expense", 52123.06),
        row("61950", "401(K) Contribution (Company)", "expense", 2520.31),
        row("61903", "Health Insurance", "expense", 3249.75, 5854.22),
        row("62101", "Federal Unemployment", "expense", 42.00),
        row("62102", "Medicare Company", "expense", 665.40),
        row("62104", "Social Security Company", "expense", 2845.15),
        row("62105", "CA - Unemployment Company", "expense", 217.00),
        row("62106", "CA - Employment Training Tax", "expense", 7.00),
        # 10/27 check figure (Intacct General Ledger at 15:05): 17 card lines on Fuel, 01/05-10/10/2026.
        row("63203", "Fuel", "expense", 1087.16),
        row("23801", "Federal Withholding", "liability", 0, 2693.00),
        row("23804", "Medicare Employee Payable", "liability", 0, 665.40),
        row("23807", "Social Security Employee Payable", "liability", 0, 2845.15),
        row("23806", "SDI Payable", "liability", 0, 596.57),
        row("23811", "State Withholding", "liability", 0, 563.02),
        # Not compensation: net pay owed, the employer-tax liability, the bank, income, a line with no employee.
        row("23700", "Payroll Liability (Net Pay)", "liability", 0, 39755.70),
        row("23802", "FUTA Payable", "liability", 0, 42.00),
        row("10100", "Chase Checking", "asset", 0, 39755.70),
        # The 1,274.24 on Greens Global's receivable in the same employee-filtered ledger is not pay (item 12).
        row("13503", "Greens Global", "asset", 1274.24),
        row("40100", "Rental Income", "income", 0, 500.00),
        row("61910", "Salary", "expense", 9999.00, b=""),
    ]


# What the payroll journal alone carries for her (the second buckets read): the
# wages, her health share (the credit on 61903), the taxes withheld and the
# net pay it credited to Payroll Liability. The company's premium on 61903 is
# a general journal debit, and the remittances that pay the withholding over
# are general journal debits too - neither is in this read.
def valinda_payroll(bucket="E-0084"):
    keep = {"61908", "61910", "62101", "62102", "62104", "62105", "62106", "23801", "23804", "23807", "23806", "23811", "23700", "23802"}
    rows = [dict(r) for r in valinda_rows(bucket) if r["account_no"] in keep and r["bucket"]]
    rows.append({"bucket": bucket, "section": "expense", "account_no": "61903", "title": "Health Insurance", "debit": 0.0, "credit": 5854.22})
    return rows


class LedgerReportTests(unittest.TestCase):
    def test_comp_line(self):
        # The payroll file's accounts by number, whatever their title says.
        self.assertEqual(comp_line("expense", "61908", "Anything"), "bonus")
        self.assertEqual(comp_line("expense", "61905", "Hourly Wages"), "payroll")
        self.assertEqual(comp_line("liability", "23101", "401k Payable"), "ded401k")
        self.assertIsNone(comp_line("liability", "23700", "Net Pay"))
        self.assertEqual((comp_line("liability", "23812", "Wage Garnishment"), comp_line("liability", "23813", "Health Insurance (Employee)")), ("dedOther", "dedHealth"))
        # Others by title: taxes first, then bonus, 401(k), health, wages; any other cost is Other Benefits.
        self.assertEqual(comp_line("expense", "70001", "Payroll Taxes - FUTA"), "futa")
        self.assertEqual(comp_line("expense", "70002", "FICA - Employer"), "socsec")
        self.assertEqual(comp_line("cogs", "70003", "State Unemployment (SUI)"), "suta")
        self.assertEqual(comp_line("expense", "70004", "Employment Training Tax"), "ett")
        self.assertEqual(comp_line("expense", "70005", "Payroll Taxes"), "otherTaxes")
        self.assertEqual(comp_line("expense", "70006", "Annual Bonus"), "bonus")
        self.assertEqual(comp_line("expense", "70007", "401(k) Match"), "k401")
        self.assertEqual(comp_line("expense", "70008", "Dental Insurance"), "health")
        self.assertEqual(comp_line("cogs", "70009", "Direct Labor Wages"), "payroll")
        self.assertEqual(comp_line("expense", "63203", "Fuel"), "otherBenefits")
        self.assertEqual(comp_line("expense", "70010", "Contract Labor"), "otherBenefits", "tagged to an employee, so it counts - by account")
        # The employee's side on the balance sheet; the employer's side and the rest are not compensation.
        self.assertEqual(comp_line("liability", "29001", "Federal Income Tax Withheld"), "fedWh")
        self.assertEqual(comp_line("liability", "29002", "Medicare Employee Payable"), "medicareWh")
        self.assertEqual(comp_line("liability", "29003", "CA - Disability Employee"), "sdi")
        self.assertEqual(comp_line("liability", "29004", "CA - Withholding"), "stateWh")
        self.assertEqual(comp_line("liability", "29005", "Wage Garnishment Payable"), "dedOther")
        self.assertIsNone(comp_line("liability", "29006", "Medicare Company Payable"))
        self.assertIsNone(comp_line("liability", "29007", "MCD Ramp Card"))
        self.assertIsNone(comp_line("asset", "10100", "Chase Checking"))
        self.assertIsNone(comp_line("income", "40100", "Rental Income"))
        # A prepaid or a receivable is never the employee's side of pay.
        self.assertIsNone(comp_line("asset", "14001", "Prepaid Health Insurance"))
        self.assertIsNone(comp_line("current_asset", "13900", "Employee Advances Receivable"))

    def test_titles_are_read_by_whole_words(self):
        """The 12/17/2026 review: a word inside another word named the line."""
        for title in ("Meals & Incidentals", "Supervision Fees", "Television & Internet", "Water & Sewage", "Holiday Party",
                      "Leasing Commissions", "Payroll Processing Fees", "Suspension Repair", "Bonus Depreciation", "Payroll Services"):
            self.assertEqual(comp_line("expense", "79999", title), "otherBenefits", title)
        self.assertEqual(comp_line("expense", "79999", "Salaries & Wages"), "payroll")
        self.assertEqual(comp_line("expense", "79999", "Holiday Pay"), "payroll")
        self.assertEqual(comp_line("expense", "79999", "Vision Insurance"), "health")
        self.assertEqual(comp_line("expense", "79999", "Pension Plan"), "k401")
        # Whole words, with their plurals and compounds (the 12/17/2026 review).
        self.assertEqual(comp_line("expense", "79999", "Employee Healthcare"), "health")
        self.assertEqual(comp_line("expense", "79999", "Pensions"), "k401")
        self.assertEqual(comp_line("expense", "79999", "Year-End Bonuses"), "bonus")

    def test_parts_of_a_line(self):
        """Sick and vacation inside Payroll; fees, advances and support inside Other Benefits."""
        def part(section, acct, title):
            return comp_part(comp_line(section, acct, title), acct, title)
        self.assertEqual((part("expense", "61906", "Sick Leave"), part("expense", "61907", "Vacation Leave"), part("expense", "61905", "Hourly Payroll")),
                         ("sick", "vacation", ""))
        self.assertEqual(part("expense", "79001", "PTO Wages"), "vacation")
        for acct, title in (("61108", "Professional Services - General"), ("61107", "Professional Services - Bookkeeping"), ("61101", "Professional Fees - Accounting"),
                            ("61103", "Development & Management"), ("50303", "Subcontractors - (COGS - Construction)"), ("79002", "Consulting"), ("79003", "Contract Labor")):
            self.assertEqual(part("cogs" if acct == "50303" else "expense", acct, title), "fees", title)
        self.assertEqual((part("expense", "63306", "Cash Advance"), part("expense", "79004", "Employee Advances")), ("advances", "advances"))
        self.assertEqual((part("expense", "63203", "Fuel"), part("expense", "61802", "Admin Application (DS)")), ("support", "support"))
        self.assertEqual(part("expense", "61908", "Bonus"), "")

    def test_paid_on_top_support_and_advances(self):
        """What went to the person, what the company paid on top and what was
        spent in support of their work are added up once, on the server; an
        advance is shown and never counted as cost."""
        def row(acct, title, debit=0.0, credit=0.0, section="expense"):
            return {"bucket": "C-1", "section": section, "account_no": acct, "title": title, "debit": debit, "credit": credit}
        got = ledger_people([row("61905", "Hourly Payroll", 1000), row("61906", "Sick Leave", 80), row("61907", "Vacation Leave", 120), row("61909", "Overtime Payroll", 50),
                             row("61908", "Bonus", 500), row("61108", "Professional Services - General", 2400, 400), row("63203", "Fuel", 300, 11),
                             row("63306", "Cash Advance", 1000, 600), row("62102", "Medicare", 25), row("61901", "401(K) Contribution (Company)", 60)], {})
        v = with_totals(got["C-1"]["lines"], workers_comp=10.0)
        self.assertEqual((v["payroll"], v["regular"], v["sick"], v["vacation"], v["overtime"], v["bonus"], v["totalPayroll"]), (1200.0, 1000.0, 80.0, 120.0, 50.0, 500.0, 1750.0))
        self.assertEqual((v["fees"], v["paid"]), (2000.0, 3750.0), "fees booked to the person are pay to them")
        self.assertEqual((v["totalBenefits"], v["totalTaxes"], v["workersComp"], v["onTop"]), (60.0, 25.0, 10.0, 95.0))
        self.assertEqual((v["support"], v["allIn"]), (289.0, 4134.0))
        self.assertEqual((v["advances"], v["advancesGiven"], v["advancesRepaid"]), (400.0, 1000.0, 600.0))
        # Intacct's layout is unchanged: Other Benefits is still every other cost line, advances included.
        self.assertEqual((v["otherBenefits"], v["totalEmployer"]), (2689.0, 4534.0))
        self.assertEqual({a["account"]: a["part"] for a in got["C-1"]["accounts"]["otherBenefits"]}, {"61108": "fees", "63203": "support", "63306": "advances"})

    def test_employee_code(self):
        self.assertEqual(employee_code("E-0084--Valinda Cranfill"), "E-0084")
        self.assertEqual(employee_code(" E-0084 "), "E-0084")
        self.assertEqual(employee_code(None), "")

    def test_valinda_matches_intacct(self):
        """10/27 item 11: Valinda Cranfill's 2026 Salaried Payroll 52,123.06 and
        Bonus 850.00, as on Intacct's report - not Time Clock's 3,540.23."""
        got = ledger_people(valinda_rows(), {"E-0084": "Valinda Cranfill"})
        self.assertEqual(list(got), ["E-0084"], "the line with no employee is left out")
        v = with_totals(got["E-0084"]["lines"])
        self.assertEqual((v["bonus"], v["payroll"], v["totalPayroll"]), (850.00, 52123.06, 52973.06))
        # Intacct's layout: Total Benefits is 401(k) and Health; Other Benefits is its own group (Fuel 1,087.16).
        self.assertEqual((v["k401"], v["health"], v["totalBenefits"], v["otherBenefits"]), (2520.31, 3249.75, 5770.06, 1087.16))
        self.assertEqual((v["futa"], v["medicare"], v["socsec"], v["suta"], v["ett"], v["totalTaxes"]), (42.0, 665.40, 2845.15, 217.0, 7.0, 3776.55))
        self.assertEqual(v["totalEmployer"], 63606.83, "Intacct's Total Employer Expenses")
        # The employee's side is not read from every journal (the 12/17/2026 pass) ...
        self.assertEqual((v["totalDeductions"], v["totalWithheld"], v["netPay"]), (0.0, 0.0, None), "payroll and no payroll journal: Net Pay is not known")
        # Each figure knows its accounts (the drill-down): Other Benefits by account, health by side.
        acc = got["E-0084"]["accounts"]
        self.assertEqual([(a["account"], a["amount"]) for a in acc["otherBenefits"]], [("63203", 1087.16)], "the receivable is not a benefit")
        self.assertEqual([(a["account"], a["side"]) for a in acc["health"]], [("61903", "d")])
        # ... it is the payroll journal's alone.
        pay = paycheck_people(valinda_payroll(), {"E-0084": "Valinda Cranfill"})["E-0084"]
        v = with_totals({**got["E-0084"]["lines"], **pay["lines"]}, paycheck=True)
        self.assertEqual((v["dedHealth"], v["totalDeductions"]), (-5854.22, -5854.22))
        self.assertEqual((v["fedWh"], v["medicareWh"], v["socsecWh"], v["sdi"], v["stateWh"], v["totalWithheld"]),
                         (-2693.0, -665.40, -2845.15, -596.57, -563.02, -7363.14))
        self.assertEqual((v["pjGross"], v["netPay"], v["netPayBooked"], v["netPayGap"]), (52973.06, 39755.70, 39755.70, 0.0),
                         "gross less the deduction less the taxes withheld, and it is what payroll credited to Payroll Liability")
        self.assertEqual([(a["account"], a["side"], a["amount"]) for a in pay["accounts"]["dedHealth"]], [("61903", "c", -5854.22)])
        self.assertEqual([(a["account"], a["amount"]) for a in pay["accounts"]["netPayBooked"]], [("23700", 39755.70)])
        self.assertEqual(v["totalEmployer"], 63606.83, "the cost side is untouched")

    def test_net_pay_is_the_payroll_journals(self):
        """2026 in production read Net Pay 51,272 high: the general journal's
        remittances netted against the withholding, the 23813 debits counted
        as pay and an advance repaid through payroll was not a deduction."""
        def row(acct, title, section, debit=0.0, credit=0.0, b="E-1"):
            return {"bucket": b, "section": section, "account_no": acct, "title": title, "debit": debit, "credit": credit}
        payroll = [row("61905", "Hourly Payroll", "expense", 2000), row("23801", "Federal Withholding", "liability", 0, 200),
                   row("23101", "401(K) Contribution (Employee)", "liability", 0, 100), row("23812", "Wage Garnishment", "liability", 0, 50),
                   row("63306", "Cash Advance", "expense", 0, 150), row("63203", "Fuel", "expense", 25),
                   row("62102", "Medicare", "expense", 29), row("23805", "Medicare Employer Payable", "liability", 0, 29),
                   row("23700", "Payroll Liability", "liability", 0, 1525)]
        # Every journal: the same lines, the remittances (debits to the liabilities) and the 23813 debit.
        every = payroll + [row("23801", "Federal Withholding", "liability", 200), row("23101", "401(K) Contribution (Employee)", "liability", 100),
                           row("23813", "Health Insurance (Employee)", "liability", 300), row("63306", "Cash Advance", "expense", 500)]
        (r,) = build_report([("cur", 2026, {"rows": every}, {"rows": payroll})], {}, {})
        v = r["cur"]
        self.assertEqual((v["fedWh"], v["ded401k"], v["dedOther"], v["dedHealth"]), (-200.0, -100.0, -50.0, 0.0), "what was withheld, not what is still owed over")
        self.assertEqual(v["paycheckOther"], -125.0, "the advance repaid comes off the paycheck; the fuel paid with it adds")
        self.assertEqual((v["netPay"], v["netPayBooked"], v["netPayGap"]), (1525.0, 1525.0, 0.0))
        self.assertEqual((v["advancesGiven"], v["advancesRepaid"], v["advances"]), (500.0, 150.0, 350.0))
        self.assertEqual([(a["account"], a["amount"]) for a in r["accounts"]["cur"]["paycheckOther"]], [("63306", -150.0), ("63203", 25.0)])
        # A net pay line tagged to somebody else (3 people in 2026) shows as a gap on both, never hidden.
        moved = [x for x in payroll if x["account_no"] != "23700"] + [row("23700", "Payroll Liability", "liability", 0, 1525, b="E-2")]
        rows = {x["code"]: x["cur"] for x in build_report([("cur", 2026, {"rows": every}, {"rows": moved})], {}, {})}
        self.assertEqual((rows["E-1"]["netPay"], rows["E-1"]["netPayGap"]), (1525.0, -1525.0))
        self.assertEqual((rows["E-2"]["netPay"], rows["E-2"]["netPayBooked"], rows["E-2"]["netPayGap"]), (0.0, 1525.0, 1525.0))
        # The payroll journal could not be read: the cost side still shows, Net Pay is not known.
        (r,) = build_report([("cur", 2026, {"rows": every}, None)], {}, {})
        self.assertEqual((r["cur"]["totalPayroll"], r["cur"]["netPay"]), (2000.0, None))

    def test_like_for_like(self):
        """A year in progress is read through today and set against the same days of last year."""
        self.assertEqual(like_for_like(["2026-01", "2026-02"], "2026-12-17"),
                         ([(2026, "2026-01-01", "2026-02-28")], [(2025, "2025-01-01", "2025-02-28")], "2026-02-28", "2025-02-28"))
        cur, prior, through, prior_through = like_for_like([f"2026-{m:02d}" for m in range(1, 13)], "2026-12-17")
        self.assertEqual((cur, prior, through, prior_through),
                         ([(2026, "2026-01-01", "2026-12-17")], [(2025, "2025-01-01", "2025-12-17")], "2026-12-17", "2025-12-17"))
        cur, prior, through, prior_through = like_for_like(["2027-11", "2027-12", "2028-01", "2028-02", "2028-03"], "2028-02-29")
        self.assertEqual((cur, through), ([(2027, "2027-11-01", "2027-12-31"), (2028, "2028-01-01", "2028-02-29")], "2028-02-29"))
        self.assertEqual((prior, prior_through), ([(2026, "2026-11-01", "2026-12-31"), (2027, "2027-01-01", "2027-02-28")], "2027-02-28"))
        self.assertEqual(like_for_like(["2027-01"], "2026-12-17")[0], [], "a period that has not started reads nothing")

    def test_net_pay_is_not_known_when_one_year_of_the_period_was_not_read(self):
        """The 12/17/2026 review: Last 12 Months spans two calendar years, read
        one at a time. When one year's payroll-journal read fails, Net Pay from
        the other year alone would be part of the period shown as all of it."""
        full = {"rows": valinda_rows(), "labels": {}}
        pj = {"rows": valinda_payroll(), "labels": {}}
        both = build_report([("cur", 2025, full, pj), ("cur", 2026, full, pj)], {}, {})
        self.assertIsNotNone(both[0]["cur"]["netPay"])
        one = build_report([("cur", 2025, full, None), ("cur", 2026, full, pj)], {}, {})
        self.assertIsNone(one[0]["cur"]["netPay"], "a year not read: not known, never a part-period sum")
        self.assertEqual(one[0]["cur"]["totalPayroll"], both[0]["cur"]["totalPayroll"], "the cost side still shows")
        prior_failed = build_report([("cur", 2026, full, pj), ("prior", 2025, full, None)], {}, {})
        self.assertIsNotNone(prior_failed[0]["cur"]["netPay"], "only the period whose read failed is not known")
        self.assertIsNone(prior_failed[0]["prior"]["netPay"])

    def test_one_person_by_period_and_by_vendor(self):
        def row(bucket, acct, title, debit=0.0, credit=0.0, section="expense"):
            return {"bucket": bucket, "section": section, "account_no": acct, "title": title, "debit": debit, "credit": credit}
        years = {"rows": [row("2024-01-01", "61905", "Hourly Payroll", 1000), row("2025-01-01", "61905", "Hourly Payroll", 2000), row("2025-01-01", "61908", "Bonus", 300),
                          row("2026-01-01", "61108", "Professional Services - General", 900), row("2026-01-01", "13000", "Accounts Receivable", 50, section="asset")]}
        pj = {"rows": [row("2025-01-01", "61905", "Hourly Payroll", 2000), row("2025-01-01", "61908", "Bonus", 300), row("2025-01-01", "23801", "Federal Withholding", 0, 230, "liability"),
                       row("2025-01-01", "23700", "Payroll Liability", 0, 2070, "liability")]}
        got = by_period(years, pj, [(2025, 2.0, "2025-01-01")])
        self.assertEqual([p["key"] for p in got], ["2024-01-01", "2025-01-01", "2026-01-01"], "oldest first")
        self.assertEqual((got[0]["values"]["paid"], got[0]["values"]["netPay"], got[0]["values"]["workersComp"]), (1000.0, None, 0.0), "no payroll journal that year, no rate yet")
        self.assertEqual((got[1]["values"]["bonus"], got[1]["values"]["netPay"], got[1]["values"]["workersComp"], got[1]["values"]["allIn"]), (300.0, 2070.0, 46.0, 2346.0))
        self.assertEqual((got[2]["values"]["fees"], got[2]["values"]["paid"], got[2]["values"]["netPay"]), (900.0, 900.0, 0.0), "a contractor year: fees, no payroll")
        vendors = by_vendor({"labels": {"V-10": "Acme Staffing"}, "rows": [
            row("V-10", "61108", "Professional Services - General", 700), row("V-10", "61107", "Professional Services - Bookkeeping", 200),
            row("V-22", "63203", "Fuel", 40), row("", "61108", "Professional Services - General", 999), row("V-10", "61905", "Hourly Payroll", 5)]})
        self.assertEqual([(v["vendor"], v["name"], v["part"], v["amount"]) for v in vendors], [("V-10", "Acme Staffing", "fees", 900.0), ("V-22", "V-22", "support", 40.0)])
        self.assertEqual([a["account"] for a in vendors[0]["accounts"]], ["61108", "61107"])

    def test_one_person_read_must_be_theirs_alone(self):
        whole = {"rows": [{"bucket": "E-0084--Valinda Cranfill", "debit": 100.0, "credit": 40.0}], "labels": {"E-0084": "V"}}
        got = as_years([(2025, whole), (2026, {"rows": []})], "e-0084")
        self.assertEqual(got, {"rows": [{"bucket": "2025-01-01", "debit": 100.0, "credit": 40.0}], "labels": {"E-0084": "V"}})
        for other in ("E-0001", "", "2026-01-01"):
            with self.assertRaises(HTTPException) as cm:
                as_years([(2025, whole), (2026, {"rows": [*whole["rows"], {"bucket": other, "debit": 5.0, "credit": 0.0}]})], "E-0084")
            self.assertEqual(cm.exception.status_code, 424)

    def test_rate_in_force_and_year_slices(self):
        entries = [(2025, 3.0, "2025-01-05T00:00:00"), (2026, 4.0, "2026-01-02T00:00:00"), (2026, 3.5, "2026-02-01T00:00:00")]
        self.assertEqual(rate_in_force(entries, 2026), (3.5, 2026), "the newest entry for the year wins")
        self.assertEqual(rate_in_force(entries, 2027), (3.5, 2026), "in force until a later year has its own")
        self.assertEqual(rate_in_force(entries, 2025), (3.0, 2025))
        self.assertIsNone(rate_in_force(entries, 2024))
        self.assertEqual(year_slices(["2025-11", "2025-12", "2026-01", "2026-02"]),
                         [(2025, "2025-11-01", "2025-12-31"), (2026, "2026-01-01", "2026-02-28")])

    def test_build_report_workers_comp_per_year_and_people(self):
        rates = {"E-0084": [(2025, 3.0, "2025-01-05"), (2026, 3.5, "2026-02-01")]}
        people = {"E-0084": {"name": "Valinda Cranfill", "email": "valinda@x.com", "companyName": "Oversite Management, Inc", "department": "Operations"}}
        slices = [
            ("cur", 2026, {"rows": valinda_rows(), "labels": {"E-0084": "Valinda C."}}),
            ("prior", 2025, {"rows": [{"bucket": "E-0084", "section": "expense", "account_no": "61910", "title": "Salary", "debit": 57176.84, "credit": 0},
                                      {"bucket": "E-0084", "section": "expense", "account_no": "61908", "title": "Bonus", "debit": 3500.0, "credit": 0}]}),
            # Someone only in last year's ledger is a row too, marked (the prior total is everybody's); someone not in People is, by the ledger's name.
            ("prior", 2025, {"rows": [{"bucket": "E-0001", "section": "expense", "account_no": "61910", "title": "Salary", "debit": 100, "credit": 0}]}),
            ("cur", 2026, {"rows": [{"bucket": "E-0099", "section": "expense", "account_no": "61905", "title": "Hourly", "debit": 400, "credit": 0}],
                           "labels": {"E-0099": "Pat Ledger"}}),
        ]
        rows = build_report(slices, rates, people)
        self.assertEqual([(r["code"], r["priorOnly"]) for r in rows if r["priorOnly"]], [("E-0001", True)])
        rows = [r for r in rows if not r["priorOnly"]]
        self.assertEqual([(r["code"], r["name"], r["inPeople"]) for r in rows], [("E-0099", "Pat Ledger", False), ("E-0084", "Valinda Cranfill", True)])
        v = rows[1]
        self.assertEqual(v["workersComp"]["cur"], [{"year": 2026, "ratePct": 3.5, "rateYear": 2026, "gross": 52973.06, "amount": 1854.06}])
        self.assertEqual(v["cur"]["workersComp"], 1854.06)
        self.assertEqual(v["cur"]["totalEmployer"], 65460.89)
        self.assertEqual((v["prior"]["totalPayroll"], v["prior"]["workersComp"]), (60676.84, 1820.31))
        self.assertTrue(v["hasRate"])
        self.assertFalse(rows[0]["hasRate"])
        self.assertEqual(rows[0]["cur"]["workersComp"], 0.0, "no rate set, no workers' comp")
        # A code People gives to somebody else (11/05/2026) prices nothing at that person's rate.
        (wrong,) = build_report([("cur", 2026, {"rows": valinda_rows(), "labels": {"E-0084": "Nishita Shah"}})], rates, people)
        self.assertEqual((wrong["nameMismatch"], wrong["inPeople"], wrong["hasRate"], wrong["cur"]["workersComp"], wrong["email"]), ("Valinda Cranfill", False, False, 0.0, ""))


class MemoBonusTests(unittest.TestCase):
    """Neil, 12/23/2026: "bonus" in the memo of a line carrying an employee is a bonus, not their main pay."""

    @staticmethod
    def row(acct, title, debit=0.0, credit=0.0, b="E-1--Pat Example", section="expense"):
        return {"bucket": b, "section": section, "account_no": acct, "title": title, "debit": debit, "credit": credit}

    @staticmethod
    def line(acct, memo, debit=0.0, credit=0.0, emp="E-1", day="2026-10-20", vendor=""):
        return {"gl_code": acct, "memo": memo, "debit": debit, "credit": credit, "employee_id": emp, "entry_date": day, "vendor_id": vendor}

    def test_bonus_lines_leave_pay_fees_and_support_for_the_bonus_line(self):
        rows = [self.row("61108", "Professional Services - General", 1000), self.row("61904", "Salary", 5000),
                self.row("62102", "Medicare Company", 100), self.row("61601", "Office Expenses", 300),
                self.row("63306", "Employee Advances", 500), self.row("61908", "Bonus", 250)]
        lines = [self.line("61108", "Diwali Bonus", 200), self.line("61904", "Bonus", 400), self.line("61601", "$50 bonus from a manager", 50),
                 self.line("62102", "Medicare on bonus", 10),        # an employer tax stays a tax
                 self.line("63306", "Advance against bonus", 100),   # an advance stays an advance
                 self.line("61908", "Bonus", 250),                   # already on the Bonus account
                 self.line("61904", "Bonus Depreciation", 1),        # not a bonus
                 self.line("61904", "Bonus", 999, emp="E-2"),        # somebody else's
                 self.line("61108", "Bonus reversed", 0, 50)]        # a credit moves too
        (p,) = ledger_people(move_memo_bonuses({"rows": rows}, lines, "employee")["rows"], {}).values()
        L = p["lines"]
        self.assertEqual((L["bonus"], L["payroll"], L["fees"], L["support"], L["medicare"], L["advances"]),
                         (250 + 200 - 50 + 400 + 50, 4600, 850, 250, 100, 500))
        self.assertEqual(sorted((a["account"], a["side"], a["amount"]) for a in p["accounts"]["bonus"]),
                         [("61108", "b", 150), ("61601", "b", 50), ("61904", "b", 400), ("61908", "", 250)])
        self.assertEqual([(a["account"], a["side"]) for a in p["accounts"]["payroll"]], [("61904", "n")])
        self.assertEqual(sorted((a["account"], a["side"], a.get("part")) for a in p["accounts"]["otherBenefits"]),
                         [("61108", "n", "fees"), ("61601", "n", "support"), ("63306", "", "advances")])
        self.assertEqual(move_memo_bonuses({"rows": rows}, [], "employee")["rows"], rows, "no bonus lines, nothing moves")

    def test_the_vendor_and_month_views_move_them_too(self):
        vend = by_vendor(move_memo_bonuses({"rows": [self.row("61108", "Professional Services - General", 1000, b="V-9")]},
                                           [self.line("61108", "New Year Bonus", 300, vendor="V-9")], "vendor"))
        self.assertEqual([(v["amount"], v["accounts"][0]["side"]) for v in vend], [(700, "n")])
        month = move_memo_bonuses({"rows": [self.row("61904", "Salary", 5000, b="2026-10-01")]}, [self.line("61904", "Bonus", 400)], "month")
        self.assertEqual(sorted((r["debit"], bool(r.get("memoBonus"))) for r in month["rows"]), [(400, True), (4600, False)])


class RouteTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._cleanup()
        db = database.SessionLocal()
        try:
            db.add(models.NexusGroup(id=GROUP_F, name="Comp Test Full", allowed_modules="accounting:full"))
            db.add(models.NexusGroup(id=GROUP_V, name="Comp Test Viewers", allowed_modules="accounting:viewer"))
            db.add(models.NexusGroupMember(group_id=GROUP_F, email=FULL))
            db.add(models.NexusGroupMember(group_id=GROUP_F, email=LIMITED))
            db.add(models.NexusGroupMember(group_id=GROUP_V, email=VIEWER))
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=LIMITED, module_id="accounting", scope_type="ledger", scope_id="15000"))
            db.add(models.NexusRole(email=ADMIN, role="owner"))
            db.add(models.NexusRole(email=WALLED, role="administrator"))
            # Valinda in People (her Intacct employee ID is her employee code) with a workers' comp rate.
            db.add(models.HrEntity(id=ENTITY, name="Oversite Management, Inc"))
            db.add(models.NexusEmployee(id=VALINDA, employee_code="E-0084", first_name="Valinda", last_name="Cranfill", work_email="Valinda@X.com",
                                        company=ENTITY, department="Operations", job_title="Area Manager III", status="active"))
            db.add(models.WorkersCompRate(id=str(uuid.uuid4()), employee_id=VALINDA, effective_year=2026, rate_pct=3.5, set_by=FULL, set_at="2026-10-28T00:00:00"))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()

        def fake_people(db, month):
            return PEOPLE, cards(month)

        self.calls = []

        async def fake_get(path, params):
            self.calls.append((path, dict(params)))
            if path.endswith("/reports/buckets"):
                if self.too_long(params):
                    raise accounting.UpstreamError(500, accounting.TOO_MANY_LINES)
                return self.buckets(params)
            if path.endswith("/reports/dimensions"):
                if self.codes is None:
                    raise accounting.UpstreamError(500, accounting.TOO_MANY_LINES)
                return {"ok": True, "values": [{"code": c, "name": ""} for c in self.codes]}
            self.assertTrue(path.endswith("/search"))
            if params.get("q") == "bonus" and "account" not in params:   # the lines whose memo says bonus
                rows = [x for x in self.memo_lines if params["from"] <= x["entry_date"] <= params["to"]]
                return {"rows": rows, "total": len(rows)}
            if "account" not in params:                 # one employee's lines, the newest first
                if self.first_line is None:
                    raise accounting.UpstreamError(500, accounting.TOO_MANY_LINES)
                return {"rows": [{"entry_date": self.first_line if params["offset"] == 2 else "2026-11-30"}], "total": 3}
            line = {"line_id": f"l-{params['account']}", "entry_id": "e1", "entry_no": "PYRJ-12", "entry_date": "2026-03-15" if params["account"] == "61908" else "2026-01-05",
                    "gl_code": params["account"], "account_name": "Bonus", "vendor_name": "", "memo": "Bonus", "debit": 850.0, "credit": 0.0,
                    "doc": "70376e43", "location_name": "(AM) GS -Valley center", "department_name": "Storage", "customer_name": None,
                    "item_name": "Fuel & EV Charging", "employee_id": "E-0084", "employee_name": "Valinda Cranfill"}
            return {"rows": [line], "total": 1}

        self._people, accounting_allocations._people_and_cards = accounting_allocations._people_and_cards, fake_people
        self._get, accounting._acct_get = accounting._acct_get, fake_get
        # 2026 is over for these tests, so its figures do not move with the day they run on.
        self._today, accounting_compensation.pacific_today = accounting_compensation.pacific_today, lambda: "2027-01-15"

    def buckets(self, params):
        """The accounting app's buckets, for the one employee on this ledger."""
        self.assertIn(params["by"], ("employee", "year", "month", "vendor"))
        self.assertIn(params.get("employee", "E-0084"), ("E-0084", "E-0001"))
        rows = valinda_payroll() if params.get("journals") else valinda_rows()
        if params.get("journals"):
            self.assertEqual(params["journals"], "PYRJ")
            if self.payroll_down:
                raise HTTPException(status_code=502, detail="Accounting did not answer")
        if params.get("employee") == "E-0001" and params["by"] != "employee":
            rows = []
        if not ("2026-01-01" >= params["from"] and params["to"] >= "2026-01-01"):
            rows = []
        rows = [r for r in rows if r["bucket"]] if params.get("employee") else rows
        key = {"year": "2026-01-01", "month": "2026-01-01", "vendor": "V-77"}.get(params["by"])
        if key:
            rows = [{**r, "bucket": key} for r in rows]
        return {"ok": True, "rows": rows, "labels": {"E-0084": "Valinda Cranfill", "V-77": "Pala Vista Gas"}}

    payroll_down = False
    memo_lines = []                                     # the ledger's lines whose memo says bonus
    first_line = "2025-06-05"                           # the employee's first line on this ledger; None = the search does not answer
    codes = ["E-0084"]                                  # every employee code on this ledger; None = the list does not answer

    def too_long(self, params):
        """The reads this ledger stops at its time limit."""
        return False

    def tearDown(self):
        accounting_allocations._people_and_cards, accounting._acct_get = self._people, self._get
        accounting_compensation.pacific_today = self._today
        self._cleanup()
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()

    def _cleanup(self):
        db = database.SessionLocal()
        try:
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_((GROUP_F, GROUP_V))).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_((GROUP_F, GROUP_V))).delete(synchronize_session=False)
            db.query(models.NexusAccessScope).filter(models.NexusAccessScope.email == LIMITED).delete(synchronize_session=False)
            db.query(models.NexusRole).filter(models.NexusRole.email.in_((ADMIN, WALLED))).delete(synchronize_session=False)
            db.query(models.WorkersCompRate).filter(models.WorkersCompRate.employee_id == VALINDA).delete(synchronize_session=False)
            db.query(models.NexusEmployee).filter(models.NexusEmployee.id == VALINDA).delete(synchronize_session=False)
            db.query(models.HrEntity).filter(models.HrEntity.id == ENTITY).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def test_viewer_and_nobody_are_refused(self):
        for who in (VIEWER, NOBODY):
            _as(who)
            self.assertEqual(self.client.get("/accounting/compensation/people?from=2026-09&to=2026-10").status_code, 403, who)
            self.assertEqual(self.client.get("/accounting/compensation/report?from=2026-09&to=2026-10").status_code, 403, who)
            self.assertEqual(self.client.get("/accounting/compensation/lines?from=2026-01-01&to=2026-12-31&employees=E-0084&accounts=61908").status_code, 403, who)

    def test_limited_full_person_is_refused(self):
        _as(LIMITED)
        r = self.client.get("/accounting/compensation/people?from=2026-09&to=2026-10")
        self.assertEqual(r.status_code, 403)
        self.assertIn("limited to certain entities", r.json()["detail"])

    def test_scoped_policy_all_lets_a_limited_full_person_read(self):
        _as(LIMITED)
        was, A.COMP_ENTITY_SCOPED_POLICY = A.COMP_ENTITY_SCOPED_POLICY, "all"
        try:
            self.assertEqual(self.client.get("/accounting/compensation/people?from=2026-09&to=2026-10").status_code, 200)
        finally:
            A.COMP_ENTITY_SCOPED_POLICY = was

    def test_controller_sees_what_a_global_admin_sees(self):
        """CR-02: Charmi (Controller - Full on Accounting, not an administrator,
        no entity rows) and Visesh (administrator) get the same report."""
        out = {}
        for who in (FULL, ADMIN):
            _as(who)
            r = self.client.get("/accounting/compensation/people?from=2026-01&to=2026-09")
            self.assertEqual(r.status_code, 200, (who, r.text))
            out[who] = r.json()
        self.assertEqual(out[FULL], out[ADMIN])
        self.assertEqual(len(out[FULL]["months"]), 9)
        # An Administrator (level 4) is walled: no entities set = no whole payroll.
        _as(WALLED)
        self.assertEqual(self.client.get("/accounting/compensation/people?from=2026-01&to=2026-09").status_code, 403)

    def test_too_large_and_too_slow_answer_422_with_a_reason(self):
        _as(FULL)
        was = (A.COMP_MAX_PERSON_MONTHS, A.COMP_TIME_BUDGET_SEC)
        try:
            A.COMP_MAX_PERSON_MONTHS = -1
            r = self.client.get("/accounting/compensation/people?from=2026-01&to=2026-09")
            self.assertEqual((r.status_code, r.json()["detail"]["code"]), (422, "too_large"), r.text)
            A.COMP_MAX_PERSON_MONTHS, A.COMP_TIME_BUDGET_SEC = was[0], -1
            r = self.client.get("/accounting/compensation/people?from=2026-01&to=2026-09")
            self.assertEqual((r.status_code, r.json()["detail"]["code"]), (422, "too_slow"), r.text)
            self.assertIn("Pick fewer months", r.json()["detail"]["message"])
        finally:
            A.COMP_MAX_PERSON_MONTHS, A.COMP_TIME_BUDGET_SEC = was

    def test_full_level_reads_people(self):
        _as(FULL)
        r = self.client.get("/accounting/compensation/people?from=2026-09&to=2026-10")
        self.assertEqual(r.status_code, 200, r.text)
        d = r.json()
        self.assertEqual((d["from"], d["to"], d["months"]), ("2026-09-01", "2026-10-31", ["2026-09", "2026-10"]))
        self.assertEqual(len(d["people"]), 2)
        self.assertNotIn("personalMin", d["people"][0])
        self.assertEqual(self.client.get("/accounting/compensation/ledger?from=2026-09&to=2026-10").status_code, 404, "the lower box's read is gone (item 16)")

    def test_report_is_the_ledger_with_people_and_workers_comp(self):
        """Items 11-14: Valinda's 2026 from the ledger, with her People record and
        workers' comp at the 2026 rate; the prior-year column is read too."""
        _as(FULL)
        r = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12")
        self.assertEqual(r.status_code, 200, r.text)
        d = r.json()
        self.assertEqual((d["from"], d["to"], d["through"]), ("2026-01-01", "2026-12-31", "2026-12-31"))
        self.assertEqual(d["prior"], {"from": "2025-01-01", "to": "2025-12-31", "through": "2025-12-31"})
        buckets = sorted((p["from"], p["to"], p.get("journals") or "") for path, p in self.calls if path.endswith("/reports/buckets"))
        self.assertEqual(buckets, [("2025-01-01", "2025-12-31", ""), ("2025-01-01", "2025-12-31", "PYRJ"), ("2026-01-01", "2026-12-31", ""), ("2026-01-01", "2026-12-31", "PYRJ")])
        (v,) = d["people"]
        self.assertEqual((v["cur"]["netPay"], v["cur"]["netPayBooked"], v["cur"]["totalWithheld"], d["paycheckRead"]), (39755.70, 39755.70, -7363.14, True))
        self.assertEqual((v["code"], v["name"], v["email"], v["companyName"], v["department"], v["title"]),
                         ("E-0084", "Valinda Cranfill", "valinda@x.com", "Oversite Management, Inc", "Operations", "Area Manager III"))
        self.assertEqual((v["cur"]["payroll"], v["cur"]["bonus"]), (52123.06, 850.0))
        self.assertEqual((v["cur"]["workersComp"], v["prior"]["totalPayroll"]), (1854.06, 0.0))
        self.assertEqual(d["notInPeople"], 0)
        self.assertEqual(self.client.get("/accounting/compensation/report?from=2026-12&to=2026-01").status_code, 400)
        self.assertEqual(self.client.get("/accounting/compensation/report?from=0000-01&to=0000-02").status_code, 400, "a year the calendar cannot hold is refused, never a 500")

    # Neil, 12/22/2026: "it keeps bugging out by saying there's too many ledger
    # lines to finish in time".
    def test_report_asks_only_for_lines_with_an_employee(self):
        _as(FULL)
        whole = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12").json()
        self.assertEqual({p.get("employee") for path, p in self.calls if path.endswith("/reports/buckets")}, {"E-0084"})
        # A list that does not answer, or a code that cannot travel, reads every line: the same report.
        for codes in (None, [], ["E-0084", "E,1"]):
            self.codes, self.calls = codes, []
            d = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12").json()
            self.assertEqual({p.get("employee") for path, p in self.calls if path.endswith("/reports/buckets")}, {None}, codes)
            self.assertEqual(d, whole)

    def test_a_read_the_ledger_stops_is_added_up_from_shorter_ones(self):
        _as(FULL)
        whole = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12").json()
        self.calls = []
        self.too_long = lambda p: (date.fromisoformat(p["to"]) - date.fromisoformat(p["from"])).days > 200
        r = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12")
        self.assertEqual((r.status_code, r.json()), (200, whole))
        reads = [(p["from"], p["to"]) for path, p in self.calls if path.endswith("/reports/buckets") and p["from"] >= "2026" and not p.get("journals")]
        self.assertEqual(sorted(reads), [("2026-01-01", "2026-07-02"), ("2026-01-01", "2026-12-31"), ("2026-07-03", "2026-12-31")])

    def test_a_ledger_that_never_answers_says_so_plainly(self):
        _as(FULL)
        self.too_long = lambda p: True
        r = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12")
        self.assertEqual((r.status_code, r.json()["detail"]), (424, accounting_compensation.LEDGER_BUSY))
        widths = {(date.fromisoformat(p["to"]) - date.fromisoformat(p["from"])).days for path, p in self.calls if path.endswith("/reports/buckets")}
        self.assertGreater(min(widths), 88, "never cut finer than quarters")

    def test_only_a_few_reads_reach_the_ledger_at_once(self):
        now, most = [0], [0]

        async def slow(path, params):
            now[0] += 1
            most[0] = max(most[0], now[0])
            await asyncio.sleep(0.01)
            now[0] -= 1
            return {"rows": [], "labels": {}}
        accounting._acct_get = slow                     # tearDown puts the real one back

        async def run():
            await asyncio.gather(*[accounting_compensation._buckets((None, None), "2026-01-01", "2026-12-31", "employee") for _ in range(6)])
        asyncio.run(run())
        self.assertEqual(most[0], accounting_compensation.LEDGER_READS)

    def test_two_stretches_add_up_to_the_cent(self):
        row = {"account_no": "61903", "title": "Health", "section": "expense", "bucket": "E-0084"}
        got = accounting_compensation.add_buckets(
            {"from": "2026-01-01", "to": "2026-06-30", "rows": [{**row, "debit": 0.1, "credit": 5.05}], "labels": {"E-0084": "V"}},
            {"from": "2026-07-01", "to": "2026-12-31", "rows": [{**row, "debit": 0.2, "credit": 1.0}, {**row, "bucket": "E-1", "debit": 3.0, "credit": 0}], "labels": {"E-1": "W"}})
        self.assertEqual([(r["bucket"], r["debit"], r["credit"]) for r in got["rows"]], [("E-0084", 0.3, 6.05), ("E-1", 3.0, 0)])
        self.assertEqual((got["from"], got["to"], got["labels"]), ("2026-01-01", "2026-12-31", {"E-0084": "V", "E-1": "W"}))
        self.assertIsNone(accounting_compensation.halves("2026-01-01", "2026-01-01"))
        self.assertEqual(accounting_compensation.halves("2024-02-28", "2024-02-29"), (("2024-02-28", "2024-02-28"), ("2024-02-29", "2024-02-29")))

    def test_report_survives_a_payroll_journal_that_does_not_answer(self):
        _as(FULL)
        self.payroll_down = True
        d = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12").json()
        (v,) = d["people"]
        self.assertEqual((d["paycheckRead"], v["cur"]["payroll"], v["cur"]["netPay"]), (False, 52123.06, None))

    def test_a_running_year_is_read_like_for_like(self):
        _as(FULL)
        accounting_compensation.pacific_today = lambda: "2026-08-20"
        d = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12").json()
        self.assertEqual((d["through"], d["prior"]["through"]), ("2026-08-20", "2025-08-20"))
        reads = sorted({(p["from"], p["to"]) for path, p in self.calls if path.endswith("/reports/buckets")})
        self.assertEqual(reads, [("2025-01-01", "2025-08-20"), ("2026-01-01", "2026-08-20")])

    def test_one_person(self):
        """Everything for one employee code: by year, by month, by vendor and
        what Nexus holds open with them - behind the report's own gate."""
        _as(VIEWER)
        self.assertEqual(self.client.get("/accounting/compensation/person?code=E-0084&from=2026-01&to=2026-12").status_code, 403)
        _as(FULL)
        db = database.SessionLocal()
        try:
            db.add(models.TimecardBonus(id="comp-bonus-1", employee_email="valinda@x.com", date="2026-03-15", description="Opened Valley Center on time", amount=850.0, created_by=FULL, created_at="2026-03-15T00:00:00", removed_at=""))
            db.add(models.TimecardBonus(id="comp-bonus-2", employee_email="valinda@x.com", date="2026-04-01", description="Entered by mistake", amount=99.0, created_by=FULL, created_at="2026-04-01T00:00:00", removed_at="2026-04-02T00:00:00"))
            db.add(models.Item(id="comp-item-1", name="Laptop", item_type="Devices", assigned_to_email="valinda@x.com", status="permanently_assigned", asset_value=1400.0, assigned_at="2026-02-01T00:00:00"))
            db.commit()
        finally:
            db.close()
        try:
            r = self.client.get("/accounting/compensation/person?code=E-0084&from=2026-01&to=2026-12")
            self.assertEqual(r.status_code, 200, r.text)
            d = r.json()
            self.assertEqual((d["code"], d["name"], d["email"], d["title"], d["inPeople"], d["failed"]), ("E-0084", "Valinda Cranfill", "valinda@x.com", "Area Manager III", True, []))
            reads = [(p["by"], p.get("journals") or "", p["employee"]) for path, p in self.calls if path.endswith("/reports/buckets")]
            years = sorted((p["from"], p["to"]) for path, p in self.calls if path.endswith("/reports/buckets") and p["by"] == "employee" and not p.get("journals"))
            self.assertEqual(years, [("2025-01-01", "2025-12-31"), ("2026-01-01", "2026-12-31"), ("2027-01-01", "2027-01-15")], "a year at a time, from their first line")
            self.assertEqual(sorted(reads), sorted([("employee", "", "E-0084")] * 3 + [("employee", "PYRJ", "E-0084")] * 3 + [
                                                    ("month", "", "E-0084"), ("month", "PYRJ", "E-0084"), ("vendor", "", "E-0084")]), "every read names the one employee")
            (y,) = d["years"]
            self.assertEqual((y["key"], y["values"]["totalPayroll"], y["values"]["netPay"], y["values"]["support"], y["values"]["workersComp"]), ("2026-01-01", 52973.06, 39755.70, 1087.16, 1854.06))
            self.assertEqual([m["key"] for m in d["months"]], ["2026-01-01"])
            self.assertEqual([(v["name"], v["part"], v["amount"]) for v in d["vendors"]], [("Pala Vista Gas", "support", 1087.16)])
            self.assertEqual(d["openWith"]["bonuses"], [{"date": "2026-03-15", "description": "Opened Valley Center on time", "amount": 850.0, "by": FULL}], "a removed bonus is not one")
            self.assertEqual(d["openWith"]["equipment"], [{"name": "Laptop", "type": "Devices", "value": 1400.0, "since": "2026-02-01"}])
            self.assertEqual(self.client.get("/accounting/compensation/person?code=E-0084;x&from=2026-01&to=2026-12").status_code, 400)
        finally:
            db = database.SessionLocal()
            try:
                db.query(models.TimecardBonus).filter(models.TimecardBonus.id.in_(("comp-bonus-1", "comp-bonus-2"))).delete(synchronize_session=False)
                db.query(models.Item).filter(models.Item.id == "comp-item-1").delete(synchronize_session=False)
                db.commit()
            finally:
                db.close()

    def test_a_bonus_in_the_memo_is_a_bonus_in_the_report_and_on_the_person(self):
        _as(FULL)
        self.memo_lines = [{"gl_code": "61910", "memo": "Q3 Bonus", "debit": 1000.0, "credit": 0.0, "employee_id": "E-0084",
                            "entry_date": "2026-01-15", "vendor_id": ""}]  # the fake files every month under January
        (v,) = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12").json()["people"]
        self.assertEqual((v["cur"]["payroll"], v["cur"]["bonus"]), (51123.06, 1850.0))
        self.assertIn({"account": "61910", "title": "Salary", "side": "b", "amount": 1000.0}, v["accounts"]["cur"]["bonus"])
        person = self.client.get("/accounting/compensation/person?code=E-0084&from=2026-01&to=2026-12").json()
        (y2026,) = [y for y in person["years"] if y["key"].startswith("2026")]
        (m,) = person["months"]
        self.assertEqual((y2026["values"]["bonus"], m["values"]["bonus"], m["values"]["payroll"]), (1850.0, 1850.0, 51123.06))
        # A line dated outside the period moves nothing.
        self.memo_lines[0]["entry_date"] = "2024-09-30"
        (v,) = self.client.get("/accounting/compensation/report?from=2026-01&to=2026-12").json()["people"]
        self.assertEqual(v["cur"]["bonus"], 850.0)

    def test_drill_down_splits_an_account_by_its_bonus_memos(self):
        _as(FULL)
        both = self.client.get("/accounting/compensation/lines?from=2026-01-01&to=2026-12-31&employees=E-0084&accounts=61908:b,61910:n").json()
        searches = {p["account"]: p for path, p in self.calls if path.endswith("/search")}
        self.assertEqual((searches["61908"]["q"], searches["61908"]["cols"]), ("bonus", '{"memo": "bonus"}'))
        self.assertNotIn("q", searches["61910"])
        # The fake ledger's one line says "Bonus": it is on the "b" side and left out of the "n" side.
        self.assertEqual([x["gl_code"] for x in both["lines"]], ["61908"])

    def test_one_person_when_their_first_line_is_not_known(self):
        """The search did not answer: every year the books could have is read, the same page."""
        _as(FULL)
        url = "/accounting/compensation/person?code=E-0084&from=2026-01&to=2026-12"
        known = self.client.get(url).json()
        self.first_line, self.calls = None, []
        r = self.client.get(url)
        self.assertEqual((r.status_code, r.json()), (200, known))
        self.assertEqual(min(p["from"] for path, p in self.calls if path.endswith("/reports/buckets")), "1990-01-01")

    def test_one_person_is_refused_when_the_ledger_answers_for_more_than_them(self):
        """If the employee filter were ever ignored, everybody's sums would read as one person's."""
        _as(FULL)
        r = self.client.get("/accounting/compensation/person?code=E-0001&from=2026-01&to=2026-12")
        self.assertEqual(r.status_code, 424, r.text)
        self.assertIn("nothing is shown", r.json()["detail"])

    def test_lines_drill_down(self):
        """Item 17: the lines behind a figure - one search per account, the health
        split by side, sorted by date, the amount as on the report."""
        _as(FULL)
        r = self.client.get("/accounting/compensation/lines?from=2026-01-01&to=2026-12-31&employees=E-0084&accounts=61908,61903:c")
        self.assertEqual(r.status_code, 200, r.text)
        d = r.json()
        searches = {p["account"]: p for path, p in self.calls if path.endswith("/search")}
        self.assertEqual(set(searches), {"61908", "61903"})
        self.assertEqual(searches["61908"]["employee"], "E-0084")
        self.assertNotIn("credit_op", searches["61908"])
        self.assertEqual((searches["61903"]["credit_op"], searches["61903"]["credit_v"]), ("gt", 0))
        self.assertEqual([(x["entry_date"], x["gl_code"], x["debit"], x["credit"], x["amount"]) for x in d["lines"]],
                         [("2026-01-05", "61903", 0.0, 0.0, 0.0), ("2026-03-15", "61908", 850.0, 0.0, 850.0)], "a split account keeps only its side")
        # Intacct's General Ledger columns travel with each line; a missing one is empty, never null.
        bonus = d["lines"][1]
        self.assertEqual((bonus["doc"], bonus["location_name"], bonus["department_name"], bonus["item_name"], bonus["employee_name"], bonus["customer_name"], bonus["entry_id"]),
                         ("70376e43", "(AM) GS -Valley center", "Storage", "Fuel & EV Charging", "Valinda Cranfill", "", "e1"))
        self.assertEqual(d["total"], 850.0)
        self.assertFalse(d["truncated"])
        # A figure that is the payroll journal's opens the payroll journal's lines; a vendor's, that vendor's.
        self.calls.clear()
        self.client.get("/accounting/compensation/lines?from=2026-01-01&to=2026-12-31&employees=E-0084&accounts=23801&payroll=true&vendor=V-77")
        (p,) = [p for path, p in self.calls if path.endswith("/search")]
        self.assertEqual((p["journals"], p["vendor"]), ("PYRJ", "V-77"))
        for q in ("employees=E-0084&accounts=61908;drop", "employees=E-0084&accounts=", "employees=&accounts=61908"):
            self.assertEqual(self.client.get(f"/accounting/compensation/lines?from=2026-01-01&to=2026-12-31&{q}").status_code, 400, q)
        self.assertEqual(self.client.get("/accounting/compensation/lines?from=2026-01&to=2026-12-31&employees=E-0084&accounts=61908").status_code, 400)


if __name__ == "__main__":
    unittest.main()
