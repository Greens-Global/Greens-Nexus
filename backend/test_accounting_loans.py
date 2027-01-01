"""Accounting -> Loans & Financing (Neil and Charmi, 10/02; Oct 6 feedback) - as tests.

Which liability accounts are loans (the classifier, with the real titles of
the 10/02 live run: credit cards named after their bank are not loans below
GL 25000; Oct 6: "Due to <entity>" and other intercompany payables ARE),
the ledger's sign (a liability owed arrives negative; owed = -amount), leaf
and ACTIVE entities only (a parent rolls its children up; a historical (H)
entity is not scanned), the review read from a small fake ledger (principal
paid = the debits to the loan's account, interest = its own interest account
matched by title or wired by hand, original principal = the first credit,
closed loans flagged), the proposals as a background job (202 with the
progress, then the result, kept until a create; a failed job answers 424
once and starts over), an idempotent create through the dashboard's row-save,
a manual loan, the payment history, the Egnyte folder links, and entity
scope on every read. The accounting service is replaced by a fake ledger -
nothing leaves the machine.

    python -m pytest test_accounting_loans.py -q
"""
import asyncio
import os
import threading
import time
import unittest
from datetime import date, timedelta
import uuid

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient

import acct_store
import auth
import cache
import database
import main
import models
from routers import accounting, accounting_dashboard, accounting_loans

models.Base.metadata.create_all(bind=database.engine)

EDITOR = "editor.loans.test@greensglobal.com"     # accounting:editor, no limit
VIEWER = "viewer.loans.test@greensglobal.com"     # accounting:viewer, no limit
LIMITED = "limited.loans.test@greensglobal.com"   # accounting:editor, entity 15000 only
EVERYONE = (EDITOR, VIEWER, LIMITED)
GROUPS = {"grp-loans-test-e": ("accounting:editor", (EDITOR, LIMITED)), "grp-loans-test-v": ("accounting:viewer", (VIEWER,))}

ENTITIES = [
    {"code": "12000", "name": "Greens Global, Inc.", "parent_code": None},
    {"code": "15000", "name": "Greens Escondido, LLC.", "parent_code": None},
    {"code": "56000", "name": "MCD Services, Inc.", "parent_code": None},
    {"code": "12027", "name": "(AM) (G) 910 S. El Camino Real", "parent_code": None},       # a parent: rolls the two below up
    {"code": "12027-1", "name": "910 S. El Camino Real - Suite 1", "parent_code": "12027"},
    {"code": "12027-2", "name": "910 S. El Camino Real - Suite 2", "parent_code": "12027"},
    {"code": "H13000", "name": "(H) Old Holdings LLC", "parent_code": None},                # historical: not scanned by default
]
LEAVES = ["12000", "12027-1", "12027-2", "15000", "56000"]
NAMES = {e["code"]: e["name"] for e in ENTITIES}

SECTIONS = {"1": "asset", "2": "liability", "3": "equity", "4": "revenue", "6": "expense", "7": "expense"}


def _ledger():
    """Posted lines per entity: (date, gl, title, debit, credit, entry). The
    section follows the first digit of the GL number."""
    L = {e["code"]: [] for e in ENTITIES}

    def post(entity, day, gl, title, debit=0.0, credit=0.0, entry=None):
        L[entity].append((day, gl, title, float(debit), float(credit), entry or f"E-{entity}-{day}-{gl}"))

    # Greens Escondido: the F&M mortgage, funded 2020, a paydown in 2025, and
    # twelve monthly payments of 4,000 principal + 6,000 interest.
    post("15000", "2020-01-15", "27100", "F&M Loan #6870", credit=1400000, entry="E-FUND")
    post("15000", "2025-06-01", "27100", "F&M Loan #6870", debit=100000, entry="E-PAYDOWN")
    for i in range(12):
        y, m = (2025, 10 + i) if i < 3 else (2026, i - 2)
        day = f"{y}-{m:02d}-01"
        post("15000", day, "27100", "F&M Loan #6870", debit=4000, entry=f"E-PMT-{day}")
        post("15000", day, "71100", "Interest - F&M 6870", debit=6000, entry=f"E-PMT-{day}")
        post("15000", day, "10100", "Operating Bank", credit=10000, entry=f"E-PMT-{day}")
        post("15000", day, "41101", "Rental Income", credit=25000, entry=f"E-RENT-{day}")
        post("15000", day, "61000", "Repairs", debit=3000, entry=f"E-REP-{day}")
    # A second loan with its own interest account.
    post("15000", "2024-01-01", "27200", "Bank of the West Loan 7788", credit=250000)
    post("15000", "2026-09-05", "27200", "Bank of the West Loan 7788", debit=1000)
    post("15000", "2026-09-05", "71200", "Interest Expense - Bank of the West 7788", debit=500)
    # Intercompany, working capital, and a loan paid off long ago.
    post("15000", "2026-01-01", "27500", "Due to Greens Global", credit=20000)
    post("15000", "2025-03-01", "27600", "Loan from Greens Global, Inc.", credit=80000)
    post("15000", "2015-01-01", "27900", "Old Wells Fargo Loan", credit=500000)
    post("15000", "2019-01-01", "27900", "Old Wells Fargo Loan", debit=500000)
    post("15000", "2026-09-10", "20100", "Accounts Payable", credit=5000)
    post("15000", "2026-09-10", "21000", "Security Deposits", credit=9000)
    post("15000", "2026-09-10", "22000", "Chase Credit Card", credit=3000)
    post("15000", "2020-01-15", "10100", "Operating Bank", debit=50000)
    post("12000", "2020-06-01", "27300", "SBA EIDL Loan", credit=150000, entry="E-EIDL")
    post("12000", "2026-09-01", "24000", "Accrued Payroll", credit=1000)
    post("56000", "2026-09-01", "20100", "Accounts Payable", credit=700)
    post("12027-1", "2021-01-01", "26008", "RJK - F&M - 6870 - (Mortgage)", credit=149679.96)
    post("12027-1", "2026-09-01", "22603", "OSM - Capital One - 5431", credit=3200)
    post("12027-2", "2021-01-01", "26023", "GE - Golden 1 Credit Union - 5860 - (Mortgage)", debit=14500000)     # a debit balance
    post("H13000", "2012-01-01", "27000", "Old Loan", credit=10000)
    return L


LEDGER = _ledger()


def _lines_of(location):
    if location == "12027":       # the parent rolls its children up
        return LEDGER["12027-1"] + LEDGER["12027-2"]
    return LEDGER.get(location, [])


def _tb(location, from_, to):
    rows = {}
    for day, gl, title, dr, cr, _ in _lines_of(location):
        if day > to:
            continue
        r = rows.setdefault(gl, {"account_no": gl, "title": title, "section": SECTIONS[gl[0]], "opening": 0.0, "debit": 0.0, "credit": 0.0})
        if day < from_:
            r["opening"] += dr - cr
        else:
            r["debit"] += dr
            r["credit"] += cr
    for r in rows.values():
        r["closing"] = round(r["opening"] + r["debit"] - r["credit"], 2)
    return {"ok": True, "rows": sorted(rows.values(), key=lambda r: r["account_no"])}


def _sheet(location, asof):
    sums = {}
    for day, gl, title, dr, cr, _ in _lines_of(location):
        if day <= asof:
            s = sums.setdefault(gl, [title, 0.0])
            s[1] += dr - cr
    sections = {}
    for gl, (title, amount) in sorted(sums.items()):
        sec = SECTIONS[gl[0]]
        if sec in ("asset", "liability", "equity"):
            sections.setdefault(sec, []).append({"account_no": gl, "title": title, "amount": round(amount, 2)})
    return {"ok": True, "sections": [{"key": k, "accounts": v} for k, v in sections.items()]}


def _search(p):
    rows = [x for x in _lines_of(p.get("location")) if x[1] == p.get("account") and (not p.get("from") or x[0] >= p["from"]) and (not p.get("to") or x[0] <= p["to"])]
    rows.sort(key=lambda x: x[0], reverse=True)
    off, lim = int(p.get("offset") or 0), int(p.get("limit") or 100)
    page = rows[off:off + lim]
    return {"ok": True, "total": len(rows), "debit": sum(x[3] for x in rows), "credit": sum(x[4] for x in rows),
            "rows": [{"entry_id": f"00000000-0000-0000-0000-{abs(hash(x[5])) % 10**12:012d}", "entry_no": x[5], "entry_date": x[0], "description": x[2], "gl_code": x[1], "account_name": x[2], "debit": x[3], "credit": x[4]} for x in page]}


CHART = [{"account_no": "10100", "title": "Operating Bank", "section": "asset", "active": True}, {"account_no": "13000", "title": "Accounts Receivable", "section": "asset", "active": True},
         {"account_no": "13503", "title": "Greens Global (AR)", "section": "asset", "active": True}, {"account_no": "13599", "title": "Old (AR)", "section": "asset", "active": False},
         {"account_no": "15708", "title": "GPK Investments - (NR)", "section": "asset", "active": True},
         {"account_no": "27200", "title": "Bank of the West Loan 7788", "section": "liability", "active": True}, {"account_no": "27900", "title": "Old Wells Fargo Loan", "section": "liability", "active": True}]


URL = "/accounting/loans/proposals?month=2026-09"
REVIEW = "/accounting/loans/review?from=2026-09-01&to=2026-09-30"


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email


class ClassifierTests(unittest.TestCase):
    """Which balance sheet accounts are proposed as loans."""

    def _c(self, title, section="liability", code="27000"):
        return accounting_loans.classify_loan_account(section, code, title, NAMES, "15000")

    def test_loan_words_and_lenders(self):
        self.assertEqual(self._c("F&M Loan #6870"), {"kind": "external", "lender": "F&M Bank"})
        self.assertEqual(self._c("Mortgage Payable - Wells Fargo"), {"kind": "external", "lender": "Wells Fargo"})
        self.assertEqual(self._c("Note Payable - Citibank"), {"kind": "external", "lender": "Citi"})
        self.assertEqual(self._c("SBA EIDL Loan"), {"kind": "external", "lender": "SBA"})
        self.assertEqual(self._c("Line of Credit"), {"kind": "external", "lender": ""})
        self.assertEqual(self._c("HELOC - Chase")["lender"], "Chase")
        self.assertEqual(self._c("Equipment Financing - Deere")["lender"], "Deere")

    def test_working_capital_and_cards_are_not_loans(self):
        for t in ("Accounts Payable", "Chase Credit Card", "Amex", "Accrued Payroll", "Payroll Liabilities", "Deferred Revenue", "Security Deposits", "Sales Tax Payable", "Clearing"):
            self.assertIsNone(self._c(t), t)
        self.assertEqual(self._c("Payroll Protection Loan")["kind"], "external")
        self.assertIsNone(self._c("HELOC Interest Payable", code="25011"))
        self.assertIsNone(self._c("Accrued Interest - Mortgage", code="25012"))
        self.assertIsNone(self._c("Accrued Interest - Related Party", code="25013"))

    def test_a_lenders_name_alone_counts_only_from_gl_25000(self):
        for code, title in (("22603", "OSM - Capital One - 5431"), ("22002", "RJK & DRK - Citi - 4110"), ("22301", "GC - Chase - 2305"), ("22114", "US Bank - Amazon - 4863")):
            self.assertIsNone(self._c(title, code=code), title)
        self.assertEqual(self._c("GE - Five Star Bank - 4953 - (Mortgage)", code="26013")["kind"], "external")
        toyota = self._c("Pentagon Credit Union - Toyota", code="27006")
        self.assertEqual(toyota["kind"], "external")
        self.assertIn("Pentagon Credit Union", toyota["lender"])
        loc = self._c("City National Bank - Gr. FLP LOC", code="27038")
        self.assertTrue(loc["lender"].startswith("City National Bank"), loc)
        self.assertEqual(self._c("Chase - Equipment Loan", code="22900")["lender"], "Chase")
        self.assertIsNone(self._c("GC - Chase - 2305", code="X-1"))

    def test_intercompany_is_included_with_or_without_a_loan_word(self):
        # Oct 6 (Charmi: "intercompany loans are missing").
        self.assertEqual(self._c("Due to Greens Global"), {"kind": "intercompany", "lender": "Greens Global, Inc."})
        self.assertEqual(self._c("Loan from Greens Global, Inc."), {"kind": "intercompany", "lender": "Greens Global, Inc."})
        self.assertEqual(self._c("Intercompany Loan - MCD"), {"kind": "intercompany", "lender": "MCD"})
        self.assertEqual(self._c("Note Payable - Related Party")["kind"], "intercompany")
        self.assertEqual(self._c("Due to Member")["kind"], "intercompany")
        self.assertEqual(self._c("Due to Officer - Rajesh")["kind"], "intercompany")
        self.assertIsNone(self._c("Due to Payroll Company"))                    # working capital stays out
        self.assertIsNone(self._c("Loan to Greens Escondido, LLC.", section="asset"))

    def test_only_liabilities(self):
        self.assertIsNone(self._c("Loan Receivable", section="asset"))
        self.assertIsNone(self._c("Member Loan", section="equity"))


class ArithmeticTests(unittest.TestCase):
    def test_owed_is_minus_the_ledger_amount_for_a_liability(self):
        self.assertEqual(accounting_loans.owed("liability", -11245000), 11245000.0)
        self.assertEqual(accounting_loans.owed("liability", 14500000), -14500000.0)
        self.assertEqual(accounting_loans.owed("asset", 50000), 50000.0)

    def test_leaf_and_active_entities(self):
        leaves, parents = accounting_loans.leaf_entities(ENTITIES)
        self.assertEqual(parents, 1)
        live, hist = accounting_loans.active_entities(ENTITIES)
        self.assertEqual(hist, 1)
        self.assertNotIn("H13000", [e["code"] for e in live])
        self.assertTrue(accounting_loans.is_historical({"code": "13001", "name": "Old Co (H)"}))
        self.assertTrue(accounting_loans.is_historical({"code": "H12001", "name": "Old Co"}))
        self.assertFalse(accounting_loans.is_historical({"code": "12001", "name": "Holdings LLC"}))
        self.assertEqual(len(accounting_loans.active_entities(ENTITIES, historical=True)[0]), len(ENTITIES))

    def test_interest_account_matching(self):
        cands = {"71100": "Interest - F&M 6870", "71200": "Interest Expense - Bank of the West 7788", "71300": "Interest Expense"}
        self.assertEqual(accounting_loans.match_interest("F&M Loan #6870", "F&M Bank", "6870", cands), "71100")
        self.assertEqual(accounting_loans.match_interest("Bank of the West Loan 7788", "Bank of the West", "", cands), "71200")
        self.assertIsNone(accounting_loans.match_interest("SBA EIDL Loan", "SBA", "", cands))
        # A tie is no match.
        self.assertIsNone(accounting_loans.match_interest("RJK Mortgage", "RJK", "", {"1": "RJK Interest A", "2": "RJK Interest B"}))
        tb = {"71100": {"title": "Interest - F&M 6870", "section": "expense"}, "42000": {"title": "Interest Income", "section": "other_income"},
              "71400": {"title": "Interest Income - Bank", "section": "expense"}, "61000": {"title": "Repairs", "section": "expense"}}
        self.assertEqual(accounting_loans.interest_candidates(tb), {"71100": "Interest - F&M 6870"})

    def test_noi_and_dscr(self):
        pnl = [{"section": "revenue", "account_no": "41101", "title": "Rental Income", "amount": 300000}, {"section": "expense", "account_no": "61000", "title": "Repairs", "amount": 36000},
               {"section": "expense", "account_no": "65000", "title": "Mortgage Interest", "amount": 76000}, {"section": "expense", "account_no": "68000", "title": "Depreciation", "amount": 48000}]
        self.assertEqual(accounting_loans.noi(pnl), {"income": 300000.0, "operatingExpenses": 36000.0, "noi": 264000.0})
        self.assertEqual(accounting_loans.dscr(201600, 126000), 1.6)
        self.assertIsNone(accounting_loans.dscr(201600, 0))

    def test_dates(self):
        self.assertEqual(accounting_loans.month_bounds("2026-02"), ("2026-02-01", "2026-02-28"))
        self.assertEqual(accounting_loans.shift_month("2026-09", 12), "2025-09")
        self.assertEqual(accounting_loans.trailing_from("2026-09-30"), "2025-10-01")
        self.assertEqual(accounting_loans.trailing_from("2028-02-29"), "2027-03-01")
        self.assertEqual(accounting_loans.period("2026-09-01", "2026-09-30"), ("2026-09-01", "2026-09-30"))
        self.assertEqual(accounting_loans.period(None, "2026-09-15"), ("2026-09-01", "2026-09-15"))
        self.assertEqual(accounting_loans.period(None, None, "2026-08"), ("2026-08-01", "2026-08-31"))
        with self.assertRaises(HTTPException):
            accounting_loans.period("2026-10-01", "2026-09-30")

    def test_review_rows_from_the_trial_balance(self):
        loans = [{"id": "A", "lender": "F&M Bank", "loan_no": "6870", "entity_code": "15000", "gl_account": "27100", "balance_source": "ledger", "is_active": True},
                 {"id": "B", "lender": "Old Wells", "entity_code": "15000", "gl_account": "27900", "balance_source": "ledger", "is_active": True},
                 {"id": "C", "lender": "Hand Kept", "entity_code": "15000", "gl_account": "", "balance_source": "manual", "balance": 1000, "is_active": True},
                 {"id": "D", "lender": "Typo", "entity_code": "15000", "gl_account": "29999", "balance_source": "ledger", "is_active": True}]
        tbs = {("15000", "period"): {k["account_no"]: k for k in _tb("15000", "2026-09-01", "2026-09-30")["rows"]},
               ("15000", "t12"): {k["account_no"]: k for k in _tb("15000", "2025-10-01", "2026-09-30")["rows"]}}
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, {}, tbs, NAMES)}
        a = rows["A"]
        self.assertEqual((a["balance"], a["principalPaid"], a["interestPaid"], a["interestAccount"], a["interestSource"]), (1252000.0, 4000.0, 6000.0, "71100", "matched"))
        self.assertEqual((a["principalPaidT12"], a["interestPaidT12"], a["debtServiceT12"], a["noiT12"], a["dscr"]), (48000.0, 72000.0, 120000.0, 264000.0, 2.2))
        self.assertEqual((rows["B"]["closed"], rows["B"]["balance"]), (True, 0.0))        # paid off: closed
        self.assertEqual((rows["C"]["wiring"], rows["C"]["balance"], rows["C"]["principalPaid"], rows["C"]["closed"]), ("manual", 1000.0, None, False))
        self.assertEqual((rows["D"]["wiring"], rows["D"]["closed"]), ("missing", False))  # never hidden: "check the wiring"
        # A wired interest account wins over the match.
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, {"A": {"interest_account": "71200"}}, tbs, NAMES)}
        self.assertEqual((rows["A"]["interestAccount"], rows["A"]["interestSource"], rows["A"]["interestPaid"]), ("71200", "wired", 500.0))

    def _tbs(self):
        return {("15000", "period"): {k["account_no"]: k for k in _tb("15000", "2026-09-01", "2026-09-30")["rows"]},
                ("15000", "t12"): {k["account_no"]: k for k in _tb("15000", "2025-10-01", "2026-09-30")["rows"]}}

    def test_a_loan_given_out_is_not_the_entitys_debt_service(self):
        """12/02/2026 review: a loan the entity GAVE is money coming in - it
        never counts in the entity's debt service, and never shows as below
        the covenant."""
        loans = [{"id": "A", "lender": "F&M Bank", "loan_no": "6870", "entity_code": "15000", "gl_account": "27100", "balance_source": "ledger", "is_active": True},
                 {"id": "G", "lender": "Note to Affiliate", "kind": "given", "entity_code": "15000", "gl_account": "13500", "balance_source": "ledger", "is_active": True}]
        tbs = self._tbs()
        note = {"account_no": "13500", "title": "Note Receivable - Affiliate", "section": "asset", "opening": 500000, "debit": 0, "credit": 50000, "closing": 450000}
        tbs[("15000", "period")]["13500"], tbs[("15000", "t12")]["13500"] = dict(note), dict(note, credit=600000)
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, {}, tbs, NAMES)}
        self.assertEqual((rows["G"]["balance"], rows["G"]["principalPaidT12"]), (450000.0, 600000.0))
        self.assertEqual((rows["A"]["entityDebtServiceT12"], rows["A"]["dscr"]), (120000.0, 2.2))      # as if G were not there
        self.assertFalse(rows["G"]["belowCovenant"])

    def test_a_trial_balance_not_read_is_not_read_never_check_wiring(self):
        loans = [{"id": "A", "lender": "F&M Bank", "loan_no": "6870", "entity_code": "15000", "gl_account": "27100", "balance_source": "ledger", "is_active": True},
                 {"id": "C", "lender": "Hand Kept", "entity_code": "15000", "gl_account": "", "balance_source": "manual", "balance": 1000, "is_active": True}]
        tbs = self._tbs()
        tbs[("15000", "t12")] = None
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, {}, tbs, NAMES)}
        self.assertEqual((rows["A"]["wiring"], rows["A"]["closed"], rows["A"]["principalPaid"], rows["A"]["dscr"]), ("unread", False, None, None))
        self.assertEqual((rows["C"]["wiring"], rows["C"]["balance"]), ("manual", 1000.0))             # a hand-kept loan is unaffected

    def test_a_line_of_credit_at_zero_stays_open_while_it_moved(self):
        loans = [{"id": "L", "lender": "F&M Bank", "entity_code": "15000", "gl_account": "27400", "balance_source": "ledger", "is_active": True},
                 {"id": "T", "lender": "Old Wells", "entity_code": "15000", "gl_account": "27500", "balance_source": "ledger", "is_active": True}]
        tbs = self._tbs()
        loc = {"account_no": "27400", "title": "F&M Line of Credit", "section": "liability", "opening": 0, "debit": 0, "credit": 0, "closing": 0}
        term = {"account_no": "27500", "title": "Old Wells - Term Loan", "section": "liability", "opening": 0, "debit": 0, "credit": 0, "closing": 0}
        tbs[("15000", "period")].update({"27400": dict(loc), "27500": dict(term)})
        tbs[("15000", "t12")].update({"27400": dict(loc, debit=80000, credit=80000), "27500": dict(term, debit=80000, credit=80000)})
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, {}, tbs, NAMES)}
        self.assertEqual((rows["L"]["lineOfCredit"], rows["L"]["balance"], rows["L"]["closed"]), (True, 0.0, False))   # drawn and repaid this year: open
        self.assertTrue(rows["T"]["closed"])                                                                         # a term loan at zero is paid off
        tbs[("15000", "t12")]["27400"] = dict(loc)
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, {}, tbs, NAMES)}
        self.assertTrue(rows["L"]["closed"])                                                                         # no activity in 12 months
        # 12/28/2026: a line with its credit limit typed is there to draw on; a term loan's never counts.
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, {"L": {"credit_limit": 500000.0}, "T": {"credit_limit": 500000.0}}, tbs, NAMES)}
        self.assertEqual((rows["L"]["closed"], rows["L"]["creditLimit"], rows["T"]["closed"]), (False, 500000.0, True))

    def test_debit_balances_stay_out_of_the_totals(self):
        rows = [{"lender": "A", "entityCode": "1", "entityName": "One", "balance": 100.0, "debitBalance": False, "debtServiceT12": 0, "interestPaidT12": 0, "noiT12": 0},
                {"lender": "A", "entityCode": "1", "entityName": "One", "balance": 40.0, "debitBalance": True, "debtServiceT12": 0, "interestPaidT12": 0, "noiT12": 0}]
        self.assertEqual(accounting_loans._totals(rows, "lender", "")[0]["balance"], 100.0)

    def test_typed_figure_reads_a_typed_zero(self):
        self.assertEqual((accounting_loans.typed_figure(0, False), accounting_loans.typed_figure(0, True), accounting_loans.typed_figure(6.1, False)), (None, 0.0, 6.1))


class CacheBoundTests(unittest.TestCase):
    """Neil's review (Oct 20): the accounting read cache and the scan jobs
    only ever grew. Expired entries go on insert, and both are capped."""

    def test_acct_cache_evicts_expired_and_caps_least_recently_used(self):
        store = {}
        accounting.cache_put(store, "old", 1, now=0.0, ttl=300.0, cap=3)
        accounting.cache_put(store, "a", 2, now=200.0, ttl=300.0, cap=3)
        accounting.cache_put(store, "b", 3, now=301.0, ttl=300.0, cap=3)
        self.assertEqual(list(store), ["a", "b"], "the expired entry went on insert")
        accounting.cache_put(store, "c", 4, now=302.0, ttl=300.0, cap=3)
        store["a"] = store.pop("a")                  # a hit moves it to the back
        accounting.cache_put(store, "d", 5, now=303.0, ttl=300.0, cap=3)
        self.assertEqual(list(store), ["c", "a", "d"], "the least recently used went first")
        for i in range(50):
            accounting.cache_put(store, f"q={i}", i, now=304.0, ttl=300.0, cap=3)
        self.assertEqual(len(store), 3)

    def test_acct_get_keeps_the_cache_bounded(self):
        calls = []
        real = (accounting._acct_get_sync, accounting._ACCT_BASE, accounting._ACCT_KEY, accounting._ACCT_CACHE_MAX)
        accounting._acct_get_sync = lambda path, params: calls.append(params) or {"ok": True, "q": params.get("q")}
        accounting._ACCT_BASE, accounting._ACCT_KEY, accounting._ACCT_CACHE_MAX = "http://accounting.invalid", "k", 5
        accounting._ACCT_CACHE.clear()
        try:
            async def run():
                for i in range(20):
                    await accounting._acct_get("/api/internal/search", {"q": f"free text {i}"})
                await accounting._acct_get("/api/internal/search", {"q": "free text 19"})
            asyncio.run(run())
            self.assertEqual(len(accounting._ACCT_CACHE), 5)
            self.assertEqual(len(calls), 20, "the last one was still a hit")
        finally:
            accounting._acct_get_sync, accounting._ACCT_BASE, accounting._ACCT_KEY, accounting._ACCT_CACHE_MAX = real
            accounting._ACCT_CACHE.clear()

    def test_scan_jobs_evict_expired_and_cap_finished_never_running(self):
        class Job:
            def __init__(self, finished_at=None, running=False):
                self.result = None if running else {"ok": True}
                self.finished = finished_at
                self.running = running

            def expired(self, now):
                return self.result is not None and now - self.finished >= accounting_loans._RESULT_TTL

            def failed(self):
                return False
        real_max = accounting_loans._JOBS_MAX
        accounting_loans._JOBS.clear()
        accounting_loans._JOBS_MAX = 4
        try:
            jobs = accounting_loans._JOBS
            jobs[("a", "loans", "old")] = Job(finished_at=0.0)
            jobs[("a", "loans", "run1")] = Job(running=True)
            jobs[("a", "loans", "f1")] = Job(finished_at=1700.0)
            accounting_loans._sweep_jobs(1900.0)
            self.assertNotIn(("a", "loans", "old"), jobs, "expired")
            jobs[("b", "loans", "run2")] = Job(running=True)
            jobs[("b", "loans", "f2")] = Job(finished_at=1800.0)
            accounting_loans._sweep_jobs(1900.0)
            self.assertEqual(len(jobs), 3)
            self.assertEqual(sorted(k[2] for k in jobs), ["f2", "run1", "run2"], "the oldest finished went; running scans stay")
            for i in range(10):
                jobs[("c", "loans", f"run{i + 3}")] = Job(running=True)
            accounting_loans._sweep_jobs(1900.0)
            self.assertTrue(all(j.running for j in jobs.values()), "only finished jobs are dropped for room")
        finally:
            accounting_loans._JOBS.clear()
            accounting_loans._JOBS_MAX = real_max


class EndpointTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(main.app)
        cls.client.__enter__()

    @classmethod
    def tearDownClass(cls):
        cls.client.__exit__(None, None, None)

    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._egnyte = os.environ.get("EGNYTE_DOMAIN")
        os.environ["EGNYTE_DOMAIN"] = "greensglobal"
        self._cleanup()
        db = database.SessionLocal()
        try:
            for gid, (mods, members) in GROUPS.items():
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
                for em in members:
                    db.add(models.NexusGroupMember(group_id=gid, email=em))
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=LIMITED, module_id="accounting", scope_type="ledger", scope_id="15000"))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        accounting_loans._JOBS.clear()
        accounting_loans._FIRST.clear()
        accounting_dashboard._CACHE.clear()
        accounting._ACCT_CACHE.clear()

        self.calls, self.saves = [], []
        self.gate = threading.Event()      # the balance sheet reads wait for this (a slow ledger)
        self.gate.set()
        self.fail_locations = False
        self.loans = [{"id": "FL1", "loan_no": "6870", "kind": "external", "lender": "F&M Bank", "entity_code": "15000", "gl_account": "27100", "balance_source": "ledger", "balance": 0, "rate_pct": 6.1, "rate_type": "fixed", "maturity": "2027-06-30", "monthly_pi": 10000, "dscr": None, "covenant_min": None, "is_active": True, "notes": "", "ledger_balance": 1252000, "ledger_asof": "2026-09-30"}]

        async def fake_get(path, params):
            clean = {k: v for k, v in params.items() if v is not None}
            self.calls.append((path, clean))
            if path.endswith("/reports/locations"):
                if self.fail_locations:
                    raise HTTPException(status_code=424, detail="Accounting service error: the ledger is closed for maintenance")
                return {"ok": True, "entities": ENTITIES}
            if path.endswith("/reports/balance-sheet"):
                while not self.gate.is_set():
                    await asyncio.sleep(0.01)
                return _sheet(clean.get("location"), clean.get("asof"))
            if path.endswith("/reports/trial-balance"):
                return _tb(clean.get("location"), clean["from"], clean["to"])
            if path.endswith("/reports/buckets"):
                if self.ledger_stops(clean):
                    raise accounting.UpstreamError(500, accounting.TOO_MANY_LINES)
                return _tb(clean.get("location"), clean["from"], clean["to"])
            if path.endswith("/search"):
                return _search(clean)
            if path.endswith("/internal/accounts"):
                if self.fail_chart:
                    raise HTTPException(status_code=424, detail="Accounting service error: closed")
                return {"ok": True, "accounts": CHART}
            return {"ok": True, "echo": clean}

        self.fail_chart = False
        self.ledger_stops = lambda params: False      # which vendor reads the ledger's time limit cancels
        self.stale_loans = None          # what a stale cached tables read (another worker) still says

        async def fake_dash(op, params, fresh_by=None):
            self.calls.append(("dash", {"op": op, **params}))
            return {"ok": True, "loans": [dict(l) for l in (self.stale_loans if self.stale_loans is not None else self.loans)]}

        def fake_dash_sync(params):      # the uncached read Change Loan saves from
            self.calls.append(("dash-fresh", dict(params)))
            return {"ok": True, "loans": [dict(l) for l in self.loans]}

        def fake_post(body):
            self.saves.append(body)
            if body.get("op") == "row-delete":
                self.loans = [l for l in self.loans if l["id"] != body["match"]["id"]]
                return {"ok": True}
            row = dict(body["row"])
            row.setdefault("id", f"FL{len(self.loans) + 1}")
            self.loans = [l for l in self.loans if l["id"] != row["id"]] + [row]
            return {"ok": True}

        self._get, accounting._acct_get = accounting._acct_get, fake_get
        self._dash, accounting_dashboard._get = accounting_dashboard._get, fake_dash
        self._post, accounting_dashboard._post_sync = accounting_dashboard._post_sync, fake_post
        self._dsync, accounting_dashboard._get_sync = accounting_dashboard._get_sync, fake_dash_sync
        self._base, self._key = accounting._ACCT_BASE, accounting._ACCT_KEY
        self._dbase, self._dkey = accounting_dashboard._BASE, accounting_dashboard._KEY
        accounting._ACCT_BASE, accounting._ACCT_KEY = "http://accounting.invalid", "test-key"
        accounting_dashboard._BASE, accounting_dashboard._KEY = "http://accounting.invalid", "test-key"

    def tearDown(self):
        self.gate.set()
        accounting._acct_get, accounting_dashboard._get, accounting_dashboard._post_sync = self._get, self._dash, self._post
        accounting_dashboard._get_sync = self._dsync
        accounting._ACCT_BASE, accounting._ACCT_KEY = self._base, self._key
        accounting_dashboard._BASE, accounting_dashboard._KEY = self._dbase, self._dkey
        accounting_loans._JOBS.clear()
        self._cleanup()
        auth.SKIP_AUTH = self._skip
        for k, v in (("NEXUS_DEV_EMAIL", self._email), ("EGNYTE_DOMAIN", self._egnyte)):
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        cache.module_grants.invalidate()

    def _cleanup(self):
        db = database.SessionLocal()
        try:
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_(tuple(GROUPS))).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_(tuple(GROUPS))).delete(synchronize_session=False)
            db.query(models.NexusAccessScope).filter(models.NexusAccessScope.email.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AccountingLoanSetting).filter(models.AccountingLoanSetting.updated_by.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AccountingLoanSetting).filter(models.AccountingLoanSetting.loan_id.in_(("FL1", "FLM"))).delete(synchronize_session=False)
            db.query(models.AccountingLoanSchedule).filter(models.AccountingLoanSchedule.loan_id.in_(("FL1", "FLM"))).delete(synchronize_session=False)
            db.query(models.AccountingLoanStressScenario).filter(models.AccountingLoanStressScenario.loan_id.in_(("FL1", "FLM"))).delete(synchronize_session=False)
            db.query(models.AccountingLoanDismissed).filter(models.AccountingLoanDismissed.dismissed_by.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AuditLog).filter(models.AuditLog.user_email.in_(EVERYONE)).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _settled(self, url=URL, timeout=10.0):
        end = time.monotonic() + timeout
        while True:
            r = self.client.get(url)
            if r.status_code != 202 or time.monotonic() > end:
                return r
            time.sleep(0.05)

    def _progress_until(self, cond, url=URL, timeout=5.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            r = self.client.get(url)
            self.assertEqual(r.status_code, 202, r.text)
            j = r.json()
            if cond(j):
                return j
            time.sleep(0.02)
        self.fail("the scan never reached the expected progress")

    def _sheet_reads(self):
        return [c[1]["location"] for c in self.calls if c[0].endswith("/reports/balance-sheet")]

    def _review(self, url=REVIEW):
        r = self.client.get(url)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    # ── The scan ────────────────────────────────────────────────────────────
    def test_the_scan_is_a_background_job_polled_until_the_result(self):
        _as(EDITOR)
        self.gate.clear()
        r = self.client.get(URL)
        self.assertEqual(r.status_code, 202, r.text)
        self.assertTrue(r.json()["scanning"])
        j = self._progress_until(lambda j: j["total"] == len(LEAVES))
        self.assertEqual((j["done"], j["scanning"]), (0, True))
        self.gate.set()
        r = self._settled()
        self.assertEqual(r.status_code, 200, r.text)
        reads = self._sheet_reads()
        self.assertEqual((sorted(reads), len(reads)), (LEAVES, len(LEAVES)))     # leaves only; neither the parent nor the (H) entity
        self.assertEqual(self.client.get(URL).status_code, 200)
        self.assertEqual(len(self._sheet_reads()), len(LEAVES))
        r = self.client.post("/accounting/loans/create", json={"month": "2026-09", "items": [{"entityCode": "12000", "glAccount": "27300"}]})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(self.client.get(URL).status_code, 202)
        self.assertEqual(self._settled().status_code, 200)
        self.assertEqual(len(self._sheet_reads()), 2 * len(LEAVES))

    def test_a_failed_scan_answers_424_once_and_starts_over(self):
        _as(EDITOR)
        self.fail_locations = True
        self.assertEqual(self.client.get(URL).status_code, 202)
        r = self._settled()
        self.assertEqual(r.status_code, 424, r.text)
        self.assertIn("closed for maintenance", r.json()["detail"])
        self.fail_locations = False
        self.assertEqual(self.client.get(URL).status_code, 202)
        self.assertEqual(self._settled().status_code, 200)

    def test_proposals_active_entities_open_loans_and_intercompany(self):
        _as(EDITOR)
        d = self._settled().json()
        self.assertEqual(d["asOf"], "2026-09-30")
        self.assertEqual((d["entitiesScanned"], d["parentsSkipped"], d["historicalSkipped"], d["paidOff"]), (5, 1, 1, 1))
        got = {(p["entityCode"], p["glAccount"]): p for p in d["proposals"]}
        self.assertEqual(set(got), {("15000", "27100"), ("15000", "27200"), ("15000", "27500"), ("15000", "27600"), ("12000", "27300"), ("12027-1", "26008"), ("12027-2", "26023")})
        self.assertEqual((got[("15000", "27100")]["status"], got[("15000", "27100")]["loanId"], got[("15000", "27100")]["balance"]), ("set_up", "FL1", 1252000.0))
        due = got[("15000", "27500")]
        self.assertEqual((due["kind"], due["internal"], due["lender"], due["status"]), ("intercompany", True, "Greens Global, Inc.", "new"))
        # The debit balance is shown as a positive figure with the flag for the hover note.
        self.assertEqual((got[("12027-2", "26023")]["balance"], got[("12027-2", "26023")]["debitBalance"]), (14500000.0, True))
        # The old Wells Fargo loan (paid off in 2019) is not proposed.
        self.assertNotIn(("15000", "27900"), got)

    def test_historical_and_picked_entities(self):
        _as(EDITOR)
        d = self._settled(URL + "&historical=true").json()
        self.assertIn(("H13000", "27000"), {(p["entityCode"], p["glAccount"]) for p in d["proposals"]})
        self.calls.clear()
        d = self._settled(URL + "&entities=12027").json()
        self.assertEqual(sorted(self._sheet_reads()), ["12027-1", "12027-2"])      # the picked entity's children only
        self.assertEqual({p["entityCode"] for p in d["proposals"]}, {"12027-1", "12027-2"})

    def test_create_writes_rows_once(self):
        _as(EDITOR)
        body = {"month": "2026-09", "items": [{"entityCode": "12000", "glAccount": "27300"}, {"entityCode": "15000", "glAccount": "27100"}, {"entityCode": "56000", "glAccount": "20100"}]}
        r = self.client.post("/accounting/loans/create", json=body)
        self.assertEqual(r.status_code, 201, r.text)
        d = r.json()
        self.assertEqual([(c["entityCode"], c["glAccount"], c["loanNo"]) for c in d["created"]], [("12000", "27300", "27300")])
        self.assertEqual([(s["glAccount"], s["why"]) for s in d["skipped"]], [("27100", "already set up"), ("20100", "not a loan account on the ledger")])
        [save] = self.saves
        self.assertEqual((save["op"], save["table"], save["by"]), ("row-save", "fin_loans", "Editor Loans Test"))
        self.assertEqual({k: save["row"][k] for k in ("loan_no", "kind", "lender", "entity_code", "gl_account", "balance_source", "balance", "is_active")},
                         {"loan_no": "27300", "kind": "external", "lender": "SBA", "entity_code": "12000", "gl_account": "27300", "balance_source": "ledger", "balance": 150000.0, "is_active": True})
        self.assertRegex(save["row"]["id"], r"^[0-9a-f-]{36}$")
        r = self.client.post("/accounting/loans/create", json=body)
        self.assertEqual((len(r.json()["created"]), len(self.saves)), (0, 1))

    def test_viewers_cannot_create(self):
        _as(VIEWER)
        self.assertEqual(self.client.post("/accounting/loans/create", json={"month": "2026-09", "items": [{"entityCode": "12000", "glAccount": "27300"}]}).status_code, 403)
        self.assertEqual(self.client.post("/accounting/loans/manual", json={"lender": "X", "entityCode": "12000"}).status_code, 403)
        self.assertEqual(self._settled().status_code, 200)

    # ── The review ──────────────────────────────────────────────────────────
    def test_review_reads_principal_and_interest_from_the_ledger(self):
        _as(EDITOR)
        d = self._review()
        self.assertEqual((d["from"], d["to"], d["trailingFrom"]), ("2026-09-01", "2026-09-30", "2025-10-01"))
        [row] = d["loans"]
        self.assertEqual((row["lender"], row["entityName"], row["balance"], row["debitBalance"], row["closed"]), ("F&M Bank", "Greens Escondido, LLC.", 1252000.0, False, False))
        self.assertEqual((row["principalPaid"], row["interestPaid"], row["debtService"]), (4000.0, 6000.0, 10000.0))
        self.assertEqual((row["interestAccount"], row["interestSource"], row["interestAccounts"][0]["title"]), ("71100", "matched", "Interest - F&M 6870"))
        self.assertEqual((row["noiT12"], row["debtServiceT12"], row["dscr"], row["covenantMin"], row["belowCovenant"]), (264000.0, 120000.0, 2.2, 1.35, False))
        self.assertEqual((row["originalPrincipal"], row["originalPrincipalDate"], row["originalPrincipalEdited"]), (1400000.0, "2020-01-15", False))
        self.assertEqual((row["ratePct"], row["maturity"], row["monthlyPayment"], row["internal"]), (6.1, "2027-06-30", 10000.0, False))
        self.assertEqual(d["summary"], {"loans": 1, "closed": 0, "balance": 1252000.0, "givenLoans": 0, "givenBalance": 0.0, "debitBalances": 0, "debitBalanceAmount": 0.0,
                                        "debtServiceT12": 120000.0, "belowCovenant": 0, "entities": 1})
        # Every ledger read went through one entity, never the whole ledger.
        self.assertTrue(all(c[1].get("location") for c in self.calls if c[0].endswith(("/trial-balance", "/search"))))

    def test_a_loan_added_elsewhere_shows_at_once(self):
        # Oct 6 (Charmi, 10/03: "I added a few of the loans and they do not
        # show up"): the review was cached per person for five minutes, so a
        # loan added under Data > Loans (or on another worker) stayed hidden.
        _as(EDITOR)
        self.assertEqual(len(self._review()["loans"]), 1)
        self.loans.append({"id": "FL9", "loan_no": "", "kind": "external", "lender": "SBA", "entity_code": "12000", "gl_account": "27300", "balance_source": "ledger", "is_active": True})
        accounting_dashboard._CACHE.clear()   # the dashboard's own 10-second cache, cleared by its row-save
        d = self._review()
        self.assertEqual([r["lender"] for r in d["loans"]], ["F&M Bank", "SBA"])
        sba = d["loans"][1]
        self.assertEqual((sba["balance"], sba["closed"], sba["originalPrincipal"]), (150000.0, False, 150000.0))
        # A loan wired to an account its entity never used is shown, flagged - not hidden.
        self.loans.append({"id": "FL10", "lender": "Typo Bank", "entity_code": "12000", "gl_account": "29999", "balance_source": "ledger", "is_active": True})
        d = self._review()
        typo = next(r for r in d["loans"] if r["id"] == "FL10")
        self.assertEqual((typo["wiring"], typo["closed"]), ("missing", False))

    def test_closed_loans_are_flagged_and_left_out_of_the_totals(self):
        _as(EDITOR)
        self.loans.append({"id": "FL2", "lender": "Wells Fargo", "entity_code": "15000", "gl_account": "27900", "balance_source": "ledger", "is_active": True})
        self.loans.append({"id": "FL3", "lender": "Retired", "entity_code": "12000", "gl_account": "27300", "balance_source": "ledger", "is_active": False})
        d = self._review()
        rows = {r["id"]: r for r in d["loans"]}
        self.assertEqual((rows["FL2"]["closed"], rows["FL3"]["closed"], rows["FL1"]["closed"]), (True, True, False))
        self.assertEqual((d["summary"]["loans"], d["summary"]["closed"], d["summary"]["balance"]), (1, 2, 1252000.0))
        self.assertEqual([g["label"] for g in d["byLender"]], ["F&M Bank"])

    def test_entities_filter(self):
        _as(EDITOR)
        self.loans.append({"id": "FL2", "lender": "SBA", "entity_code": "12000", "gl_account": "27300", "balance_source": "ledger", "is_active": True})
        d = self._review(REVIEW + "&entities=12000")
        self.assertEqual([r["id"] for r in d["loans"]], ["FL2"])
        _as(LIMITED)
        self.assertEqual(self.client.get(REVIEW + "&entities=12000").status_code, 403)

    def test_edit_saves_the_typed_fields_and_the_wiring(self):
        _as(EDITOR)
        r = self.client.put("/accounting/loans/FL1", json={"ratePct": 6.25, "rateType": "variable", "maturity": "2028-01-31", "monthlyPayment": 11000, "covenantMin": 1.5,
                                                         "lender": "F&M Bank - Escondido", "loanNo": "6870-A", "interestAccount": "71200", "originalPrincipal": 1500000,
                                                         "internal": True, "docsPath": "/Shared/Loans/F&M 6870/Documents",
                                                         "statementsPath": "https://greensglobal.egnyte.com/app/index.do#storage/files/1/Shared/Loans/F%26M%206870/Statements"})
        self.assertEqual(r.status_code, 200, r.text)
        [save] = self.saves
        self.assertEqual({k: save["row"][k] for k in ("id", "rate_pct", "rate_type", "maturity", "monthly_pi", "covenant_min", "lender", "loan_no", "gl_account", "balance_source")},
                         {"id": "FL1", "rate_pct": 6.25, "rate_type": "variable", "maturity": "2028-01-31", "monthly_pi": 11000, "covenant_min": 1.5, "lender": "F&M Bank - Escondido", "loan_no": "6870-A", "gl_account": "27100", "balance_source": "ledger"})
        self.assertNotIn("ledger_balance", save["row"])
        [row] = self._review()["loans"]
        self.assertEqual((row["lender"], row["loanNo"], row["glAccount"]), ("F&M Bank - Escondido", "6870-A", "27100"))      # the GL wiring is kept
        self.assertEqual((row["interestAccount"], row["interestSource"], row["interestPaid"]), ("71200", "wired", 500.0))
        self.assertEqual((row["originalPrincipal"], row["originalPrincipalEdited"], row["originalPrincipalLedger"], row["internal"]), (1500000.0, True, None, True))
        self.assertEqual((row["docsPath"], row["statementsPath"]), ("/Shared/Loans/F&M 6870/Documents", "/Shared/Loans/F&M 6870/Statements"))
        self.assertEqual(row["docsUrl"], "https://greensglobal.egnyte.com/app/index.do#storage/files/1/Shared/Loans/F%26M%206870/Documents")   # encoded since 11/05/2026 (Urmi: "&" broke the link)
        # Back to automatic: null clears the interest account and the original principal.
        self.client.put("/accounting/loans/FL1", json={"interestAccount": None, "originalPrincipal": None, "internal": None})
        [row] = self._review()["loans"]
        self.assertEqual((row["interestSource"], row["originalPrincipal"], row["originalPrincipalEdited"], row["internal"]), ("matched", 1400000.0, False, False))
        # Re-wiring the principal account.
        self.client.put("/accounting/loans/FL1", json={"glAccount": "27200"})
        [row] = self._review()["loans"]
        self.assertEqual((row["glAccount"], row["balance"], row["principalPaid"]), ("27200", 249000.0, 1000.0))

    def test_edit_clears_rate_payment_and_covenant_with_null(self):
        """Change Loan sends null for a Rate %, Monthly Payment or Covenant
        Minimum that was cleared: each reads back as not set."""
        _as(EDITOR)
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"ratePct": 6.25, "monthlyPayment": 11000, "covenantMin": 1.5}).status_code, 200)
        r = self.client.put("/accounting/loans/FL1", json={"ratePct": None, "monthlyPayment": None, "covenantMin": None})
        self.assertEqual(r.status_code, 200, r.text)
        [row] = self._review()["loans"]
        self.assertEqual((row["ratePct"], row["monthlyPayment"], row["covenantTyped"], row["covenantMin"]), (None, None, False, 1.35))
        # A field not sent is left alone.
        self.client.put("/accounting/loans/FL1", json={"ratePct": 5})
        self.client.put("/accounting/loans/FL1", json={"lender": "F&M Bank"})
        [row] = self._review()["loans"]
        self.assertEqual(row["ratePct"], 5.0)

    def test_a_zero_rate_and_a_zero_payment_save(self):
        """12/02/2026 review: 0% typed under Change Loan read back as "not
        set" - fin_loans keeps 0 for that. Nexus marks it typed."""
        _as(EDITOR)
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"ratePct": 0, "monthlyPayment": 0}).status_code, 200)
        [row] = self._review()["loans"]
        self.assertEqual((row["ratePct"], row["monthlyPayment"]), (0.0, 0.0))
        self.client.put("/accounting/loans/FL1", json={"ratePct": None, "monthlyPayment": None})
        [row] = self._review()["loans"]
        self.assertEqual((row["ratePct"], row["monthlyPayment"]), (None, None))
        self.client.put("/accounting/loans/FL1", json={"ratePct": 0})
        self.client.put("/accounting/loans/FL1", json={"ratePct": 4.5})
        [row] = self._review()["loans"]
        self.assertEqual(row["ratePct"], 4.5)

    def test_two_edits_to_different_fields_both_survive(self):
        """Neil's review (Oct 20): Change Loan re-saved the whole fin_loans row
        from a tables read cached for seconds, so a second edit served from a
        stale cache put back what the first one changed. The save now reads
        the row fresh and lays only the sent fields over it."""
        _as(EDITOR)
        self.stale_loans = [dict(l) for l in self.loans]      # the other worker's cached copy
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"ratePct": 7.5}).status_code, 200)
        r = self.client.put("/accounting/loans/FL1", json={"lender": "F&M Bank - Escondido"})
        self.assertEqual(r.status_code, 200, r.text)
        [loan] = self.loans
        self.assertEqual((loan["rate_pct"], loan["lender"]), (7.5, "F&M Bank - Escondido"), "both edits survive")
        self.assertEqual(self.saves[-1]["row"]["rate_pct"], 7.5)
        self.assertEqual(r.json()["row"]["rate_pct"], 7.5)
        self.assertTrue(any(c[0] == "dash-fresh" for c in self.calls), "the save read the row fresh")
        # Removed meanwhile (fresh read has no such row): 404, nothing saved.
        self.loans = []
        n = len(self.saves)
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"ratePct": 8}).status_code, 404)
        self.assertEqual(len(self.saves), n)

    def test_display_name_lookups_run_off_the_event_loop(self):
        """Neil's review (Oct 20): the async loan routes looked the editor's
        name up in the database on the event loop. It runs in a thread now."""
        def on_loop() -> bool:
            try:
                asyncio.get_running_loop()
                return True
            except RuntimeError:
                return False
        seen = []
        real = accounting_dashboard._display_name

        def name(db, email):
            seen.append(on_loop())
            return "Test Editor"
        accounting_dashboard._display_name = name
        try:
            _as(EDITOR)
            self.assertEqual(self.client.put("/accounting/loans/FL1", json={"ratePct": 6.5}).status_code, 200)
            self.assertEqual(self.client.post("/accounting/loans/manual", json={"lender": "Off Loop Lender", "entityCode": "12000"}).status_code, 201)
            self.assertEqual(self.client.delete("/accounting/loans/FL1").status_code, 200)
        finally:
            accounting_dashboard._display_name = real
        self.assertEqual(seen, [False, False, False])
        self.assertTrue(all(s.get("by") == "Test Editor" for s in self.saves))

    def test_edit_validation(self):
        _as(EDITOR)
        bad = [{"rateType": "floating"}, {"maturity": "06/30/2027"}, {"lender": " "}, {"glAccount": "27 100"}, {"monthlyPayment": -1},
               {"docsPath": "C:/Loans"}, {"docsPath": "https://evil.example.com/app/index.do#storage/files/1/Shared/X"}, {"docsPath": "https://greensglobal.egnyte.com/navigate/file/abc"}]
        for b in bad:
            self.assertEqual(self.client.put("/accounting/loans/FL1", json=b).status_code, 400, b)
        self.assertEqual(self.saves, [])
        self.assertEqual(self.client.put("/accounting/loans/NOPE", json={"ratePct": 1}).status_code, 404)
        _as(VIEWER)
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"ratePct": 1}).status_code, 403)

    def test_the_guarantee_record_is_kept_beside_the_loan(self):
        """11/21/2026 (Neil): recourse and the guarantors, typed under Change
        Loan, read back on the loan row - and nothing of it goes to fin_loans."""
        _as(EDITOR)
        [row] = self._review()["loans"]
        self.assertEqual((row["recourse"], row["guarantors"]), ("", []))
        r = self.client.put("/accounting/loans/FL1", json={"recourse": "limited", "guarantors": [
            {"name": " Asha  Greene ", "kind": "limited", "amount": 350000, "burnOff": "Falls away once DSCR holds 1.35x for four quarters"},
            {"name": "Greene Family Trust", "kind": "carve_out", "amount": 99}]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.saves, [])                      # kept by Nexus: the accounting app's row is not re-saved
        [row] = self._review()["loans"]
        self.assertEqual(row["recourse"], "limited")
        self.assertEqual(row["guarantors"], [
            {"name": "Asha Greene", "kind": "limited", "amount": 350000.0, "burnOff": "Falls away once DSCR holds 1.35x for four quarters"},
            {"name": "Greene Family Trust", "kind": "carve_out", "amount": None, "burnOff": ""}])
        # A field not sent is left alone; the list is replaced whole; '' and [] clear.
        self.client.put("/accounting/loans/FL1", json={"ratePct": 5})
        [row] = self._review()["loans"]
        self.assertEqual((row["recourse"], len(row["guarantors"])), ("limited", 2))
        self.client.put("/accounting/loans/FL1", json={"guarantors": [{"name": "Asha Greene", "kind": "full"}]})
        [row] = self._review()["loans"]
        self.assertEqual((row["recourse"], row["guarantors"]), ("limited", [{"name": "Asha Greene", "kind": "full", "amount": None, "burnOff": ""}]))
        self.client.put("/accounting/loans/FL1", json={"recourse": "", "guarantors": []})
        [row] = self._review()["loans"]
        self.assertEqual((row["recourse"], row["guarantors"]), ("", []))
        # Refused in plain words, nothing kept.
        for b, words in (({"recourse": "partial"}, "Recourse is Full Recourse, Limited Recourse or Non-Recourse."),
                         ({"guarantors": [{"name": "Asha", "kind": "limited"}]}, "Asha: a limited guarantee needs its amount."),
                         ({"guarantors": [{"name": ""}]}, "Each guarantor needs a name.")):
            r = self.client.put("/accounting/loans/FL1", json=b)
            self.assertEqual((r.status_code, r.json()["detail"]), (400, words), b)
        [row] = self._review()["loans"]
        self.assertEqual((row["recourse"], row["guarantors"]), ("", []))
        _as(VIEWER)
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"recourse": "full"}).status_code, 403)
        # The change is audited with what was sent.
        db = database.SessionLocal()
        try:
            audits = db.query(models.AuditLog).filter(models.AuditLog.action == "accounting_loan_changed", models.AuditLog.resource_id == "FL1").all()
            self.assertTrue(any('"recourse": "limited"' in (a.details or "") for a in audits))
        finally:
            db.close()

    def test_the_prepayment_penalty_is_kept_beside_the_loan(self):
        """12/28/2026 (Neil): typed under Change Loan, read back on the row, nothing of it in fin_loans."""
        _as(EDITOR)
        [row] = self._review()["loans"]
        self.assertIsNone(row["prepayment"])
        r = self.client.put("/accounting/loans/FL1", json={"prepayment": {"kind": "step_down", "starts": "2025-08-26", "steps": [3, 2, 1], "terms": " 3% Year 1,  2% Year 2 "}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.saves, [])
        kept = {"kind": "step_down", "percent": None, "ends": "", "starts": "2025-08-26", "steps": [3.0, 2.0, 1.0], "terms": "3% Year 1, 2% Year 2"}
        self.client.put("/accounting/loans/FL1", json={"recourse": "full"})       # a field not sent is left alone
        [row] = self._review()["loans"]
        self.assertEqual(row["prepayment"], kept)
        r = self.client.put("/accounting/loans/FL1", json={"prepayment": {"kind": "flat"}})
        self.assertEqual((r.status_code, r.json()["detail"]), (400, "A flat percent penalty needs its percent, like 1."))
        [row] = self._review()["loans"]
        self.assertEqual(row["prepayment"], kept)
        self.client.put("/accounting/loans/FL1", json={"prepayment": None})
        [row] = self._review()["loans"]
        self.assertIsNone(row["prepayment"])
        _as(VIEWER)
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"prepayment": None}).status_code, 403)

    def test_the_loan_officer_is_kept_beside_the_loan(self):
        _as(EDITOR)
        self.assertIsNone(self._review()["loans"][0]["loanOfficer"])
        sent = {"name": " Dana  Reyes ", "phone": "+1 (916) 555-0142", "email": "dana@bank.example"}
        r = self.client.put("/accounting/loans/FL1", json={"loanOfficer": sent})
        self.assertEqual((r.status_code, self.saves), (200, []), r.text)
        kept = {**sent, "name": "Dana Reyes"}
        self.assertEqual(self._review()["loans"][0]["loanOfficer"], kept)
        r = self.client.put("/accounting/loans/FL1", json={"loanOfficer": {"email": "dana at bank"}})
        self.assertEqual((r.status_code, r.json()["detail"]), (400, "The loan officer's email is not an email address."))
        self.assertEqual(self._review()["loans"][0]["loanOfficer"], kept)
        self.client.put("/accounting/loans/FL1", json={"loanOfficer": {"name": " "}})      # all blank = nobody
        self.assertIsNone(self._review()["loans"][0]["loanOfficer"])

    def test_a_line_of_credit_added_by_hand(self):
        _as(EDITOR)
        body = {"lender": "City National Bank", "entityCode": "12000", "loanType": "line_of_credit", "creditLimit": 1800000}
        r = self.client.post("/accounting/loans/manual", json=body)
        self.assertEqual(r.status_code, 201, r.text)
        lid = r.json()["loanId"]
        row = next(x for x in self._review()["loans"] if x["id"] == lid)
        self.assertEqual((row["lineOfCredit"], row["creditLimit"], row["balance"], row["closed"]), (True, 1800000.0, 0.0, False))
        self.client.put(f"/accounting/loans/{lid}", json={"creditLimit": 2000000})
        self.assertEqual(next(x for x in self._review()["loans"] if x["id"] == lid)["creditLimit"], 2000000.0)
        self.assertEqual(self.client.put(f"/accounting/loans/{lid}", json={"creditLimit": -1}).status_code, 400)
        self.assertEqual(self.client.post("/accounting/loans/manual", json={**body, "creditLimit": -1}).status_code, 400)

    def test_one_account_is_one_loan(self):
        """A second loan on FL1's account would read its balance again (review, 01/01/2027)."""
        _as(EDITOR)
        r = self.client.post("/accounting/loans/manual", json={"lender": "Again", "entityCode": "15000", "glAccount": "27100"})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("F&M Bank", r.json()["detail"])
        self.assertEqual(self.saves, [])
        self.loans.append({**self.loans[0], "id": "FL2", "gl_account": "27200"})
        self.assertEqual(self.client.put("/accounting/loans/FL2", json={"glAccount": "27100"}).status_code, 409)
        self.assertEqual(self.client.put("/accounting/loans/FL2", json={"lender": "Renamed"}).status_code, 200)

    def test_manual_loan(self):
        _as(EDITOR)
        r = self.client.post("/accounting/loans/manual", json={"lender": "Rajesh Family Trust", "entityCode": "12000", "loanNo": "RFT-1", "originalPrincipal": 300000, "balance": 250000,
                                                              "ratePct": 5, "rateType": "fixed", "maturity": "2030-12-31", "monthlyPayment": 3200, "internal": True})
        self.assertEqual(r.status_code, 201, r.text)
        lid = r.json()["loanId"]
        [save] = self.saves
        self.assertEqual({k: save["row"][k] for k in ("lender", "entity_code", "loan_no", "gl_account", "balance_source", "balance", "monthly_pi", "kind")},
                         {"lender": "Rajesh Family Trust", "entity_code": "12000", "loan_no": "RFT-1", "gl_account": "", "balance_source": "manual", "balance": 250000.0, "monthly_pi": 3200, "kind": "intercompany"})
        row = next(x for x in self._review()["loans"] if x["id"] == lid)
        self.assertEqual((row["wiring"], row["balance"], row["originalPrincipal"], row["originalPrincipalEdited"], row["internal"], row["principalPaid"]), ("manual", 250000.0, 300000.0, True, True, None))
        # 12/15/2026 ("Test 1234" showed Closed): no balance typed is not paid off.
        self.loans.extend([{"id": "M0", "lender": "Test 1234", "entity_code": "12000", "gl_account": "", "balance_source": "manual", "balance": 0, "is_active": True},
                           {"id": "M1", "lender": "Old Note", "entity_code": "12000", "gl_account": "", "balance_source": "manual", "balance": 0, "is_active": False}])
        rows = {x["id"]: x for x in self._review()["loans"]}
        self.assertEqual((rows["M0"]["closed"], rows["M1"]["closed"]), (False, True))   # closed only by unticking Active
        # 12/15/2026: the principal and interest accounts picked on the way in.
        self.saves.clear()
        r = self.client.post("/accounting/loans/manual", json={"lender": "SBA", "entityCode": "12000", "balance": 999, "glAccount": "27300", "interestAccount": "71100"})
        self.assertEqual(r.status_code, 201, r.text)
        [save] = self.saves
        self.assertEqual((save["row"]["gl_account"], save["row"]["balance_source"], save["row"]["balance"]), ("27300", "ledger", 0))
        for bad in ({"glAccount": "27-300; x"}, {"interestAccount": "abc def"}):
            self.assertEqual(self.client.post("/accounting/loans/manual", json={"lender": "X", "entityCode": "12000", **bad}).status_code, 400, bad)
        for b in ({"lender": "", "entityCode": "12000"}, {"lender": "X", "entityCode": ""}, {"lender": "X", "entityCode": "99999"}, {"lender": "X", "entityCode": "12000", "balance": -5}):
            self.assertEqual(self.client.post("/accounting/loans/manual", json=b).status_code, 400, b)
        _as(LIMITED)
        self.assertEqual(self.client.post("/accounting/loans/manual", json={"lender": "X", "entityCode": "12000"}).status_code, 403)

    def test_payment_history_and_accounts(self):
        _as(EDITOR)
        r = self.client.get("/accounting/loans/FL1/history?to=2026-09-30&interest=71100")
        self.assertEqual(r.status_code, 200, r.text)
        d = r.json()
        p = d["principal"]
        self.assertEqual((p["account"], p["total"], p["debit"], p["credit"]), ("27100", 14, 148000.0, 1400000.0))
        self.assertEqual(p["lines"][0]["date"], "2026-09-01")         # newest first
        self.assertTrue(p["lines"][0]["entryId"])
        [i] = d["interest"]
        self.assertEqual((i["account"], i["total"], i["debit"]), ("71100", 12, 72000.0))
        # The period only.
        d = self.client.get("/accounting/loans/FL1/history?from=2026-09-01&to=2026-09-30&interest=71100").json()
        self.assertEqual((d["principal"]["total"], d["principal"]["debit"], d["interest"][0]["debit"]), (1, 4000.0, 6000.0))
        self.assertEqual(self.client.get("/accounting/loans/NOPE/history").status_code, 404)
        a = self.client.get("/accounting/loans/accounts?entity=15000&to=2026-09-30").json()
        self.assertEqual(a["interest"][0]["code"], "71100")
        self.assertTrue(a["interest"][0]["interest"])
        self.assertIn("27100", [x["code"] for x in a["principal"]])
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/loans/accounts?entity=12000").status_code, 403)

    # ── AR accounts (Charmi, 12/18/2026) ────────────────────────────────────
    def test_every_ar_code_is_offered_posted_to_or_not(self):
        _as(EDITOR)
        url = "/accounting/loans/accounts?entity=15000&to=2026-09-30"
        a = self.client.get(url).json()
        ar = {x["code"]: x for x in a["principal"] if x["receivable"]}
        self.assertEqual(sorted(ar), ["13000", "13503", "15708"])  # not the bank, not the inactive one; the (NR) note too
        self.assertTrue(ar["13503"]["unused"])
        self.fail_chart = True
        a = self.client.get(url).json()
        self.assertIn("27100", [x["code"] for x in a["principal"]])
        self.assertTrue(a["notes"])

    def test_a_loan_on_an_ar_account_is_one_given_out(self):
        _as(EDITOR)
        before = self._review()["summary"]["balance"]
        r = self.client.post("/accounting/loans/manual", json={"lender": "Greens Global", "entityCode": "15000", "glAccount": "13503", "internal": True})
        self.assertEqual((r.status_code, r.json()["row"]["kind"]), (201, "given"), r.text)
        LEDGER["15000"].append(("2026-01-05", "13503", "Greens Global (AR)", 30000.0, 0.0, "E-AR"))
        self.addCleanup(LEDGER["15000"].pop)
        d = self._review()
        row = next(x for x in d["loans"] if x["glAccount"] == "13503")
        self.assertEqual((row["balance"], row["debitBalance"]), (30000.0, False))
        self.assertEqual((d["summary"]["balance"], d["summary"]["givenBalance"], d["summary"]["givenLoans"]), (before, 30000.0, 1))
        self.assertEqual(sum(g["balance"] for g in d["byEntity"]), before)

    # ── NR accounts (Urmi, 12/20/2026) ──────────────────────────────────────
    def test_the_receivable_rule_takes_nr_and_notes_receivable(self):
        r = accounting_loans.is_receivable
        self.assertTrue(r("asset", "GPK Investments - (NR)"))
        self.assertTrue(r("asset", "Oversite (N/R)"))
        self.assertTrue(r("asset", "Notes Receivable - Affiliate"))
        self.assertTrue(r("asset", "Greens Global (AR)"))
        self.assertFalse(r("asset", "Operating Bank"))
        self.assertFalse(r("asset", "NRG Deposit"))               # the letters alone are not a note
        self.assertFalse(r("liability", "GPK Investments - (NR)"))  # only money owed TO the entity

    def test_a_loan_on_an_nr_account_is_one_given_out(self):
        _as(EDITOR)
        before = self._review()["summary"]["balance"]
        r = self.client.post("/accounting/loans/manual", json={"lender": "GPK Investments", "entityCode": "15000", "glAccount": "15708", "internal": True})
        self.assertEqual((r.status_code, r.json()["row"]["kind"]), (201, "given"), r.text)
        LEDGER["15000"].append(("2026-01-05", "15708", "GPK Investments - (NR)", 25000.0, 0.0, "E-NR"))
        self.addCleanup(LEDGER["15000"].pop)
        d = self._review()
        row = next(x for x in d["loans"] if x["glAccount"] == "15708")
        self.assertEqual((row["kind"], row["balance"], row["debitBalance"]), ("given", 25000.0, False))
        self.assertEqual((d["summary"]["balance"], d["summary"]["givenBalance"], d["summary"]["givenLoans"]), (before, 25000.0, 1))
        self.assertEqual(sum(g["balance"] for g in d["byEntity"]), before)
        # Posted to now, it is offered from the trial balance and still marked receivable.
        a = self.client.get("/accounting/loans/accounts?entity=15000&to=2026-09-30").json()
        nr = next(x for x in a["principal"] if x["code"] == "15708")
        self.assertTrue(nr["receivable"])
        self.assertFalse(nr.get("unused", False))

    def test_changing_the_principal_account_changes_what_the_loan_is(self):
        _as(EDITOR)
        kind = lambda: next(l for l in self.loans if l["id"] == "FL1")["kind"]  # noqa: E731
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"glAccount": "13503"}).status_code, 200)
        self.assertEqual(kind(), "given")
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"glAccount": ""}).status_code, 200)
        self.assertEqual(kind(), "given")          # taking the account off says nothing about which it is
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"glAccount": "27200"}).status_code, 200)
        self.assertEqual(kind(), "external")
        saves, self.fail_chart = len(self.saves), True
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"glAccount": "13503"}).status_code, 424)
        self.assertEqual(len(self.saves), saves)   # never guessed

    def test_a_limited_person_sees_only_their_entities(self):
        _as(LIMITED)
        d = self._settled().json()
        self.assertEqual({p["entityCode"] for p in d["proposals"]}, {"15000"})
        self.assertEqual(set(self._sheet_reads()), {"15000"})
        self.assertEqual(self.client.post("/accounting/loans/create", json={"month": "2026-09", "items": [{"entityCode": "12000", "glAccount": "27300"}]}).status_code, 403)
        self.assertEqual(self.saves, [])
        self.loans.append({"id": "FL2", "loan_no": "9001", "kind": "external", "lender": "SBA", "entity_code": "12000", "gl_account": "27300", "balance_source": "ledger", "balance": 0, "is_active": True})
        r = self._review()
        self.assertEqual([x["entityCode"] for x in r["loans"]], ["15000"])
        self.assertEqual(self.client.put("/accounting/loans/FL2", json={"ratePct": 1}).status_code, 404)
        self.assertEqual(self.client.get("/accounting/loans/FL2/history").status_code, 404)

    # ── Oct 7: delete, loan type, by entity, NOI ────────────────────────────
    def test_delete_removes_the_loan_and_what_nexus_keeps_and_remembers_a_ledger_loan(self):
        db = database.SessionLocal()
        try:
            db.add(models.AccountingLoanSchedule(id=str(uuid.uuid4()), loan_id="FL1", entity_code="15000", rows=[]))
            db.add(models.AccountingLoanStressScenario(id=str(uuid.uuid4()), loan_id="FL1", entity_code="15000", name="x", params={}))
            db.add(models.AccountingLoanSetting(loan_id="FL1", entity_code="15000", docs_path="/Shared/Loans", interest_account="", statements_path=""))
            db.commit()
        finally:
            db.close()
        _as(VIEWER)
        self.assertEqual(self.client.delete("/accounting/loans/FL1").status_code, 403)
        _as(EDITOR)
        self.assertEqual(self.client.delete("/accounting/loans/NOPE").status_code, 404)
        r = self.client.delete("/accounting/loans/FL1")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["dismissed"])
        self.assertEqual({k: self.saves[-1][k] for k in ("op", "table", "match")}, {"op": "row-delete", "table": "fin_loans", "match": {"id": "FL1"}})
        self.assertEqual(self._review()["loans"], [])
        db = database.SessionLocal()
        try:
            for m in (models.AccountingLoanSchedule, models.AccountingLoanStressScenario, models.AccountingLoanSetting):
                self.assertEqual(db.query(m).filter(m.loan_id == "FL1").count(), 0, m.__name__)
            [gone] = db.query(models.AccountingLoanDismissed).filter(models.AccountingLoanDismissed.entity_code == "15000").all()
            self.assertEqual((gone.gl_account, gone.loan_id, gone.dismissed_by), ("27100", "FL1", EDITOR))
            [audit] = db.query(models.AuditLog).filter(models.AuditLog.action == "accounting_loan_removed").all()
            self.assertEqual((audit.user_email, audit.resource_id), (EDITOR, "FL1"))
        finally:
            db.close()
        # The ledger setup does not offer it again; ticking it (Show Removed) sets it up and forgets the removal.
        d = self._settled().json()
        fm = next(p for p in d["proposals"] if p["glAccount"] == "27100")
        self.assertEqual((fm["status"], d["removed"]), ("dismissed", 1))
        r = self.client.post("/accounting/loans/create", json={"month": "2026-09", "items": [{"entityCode": "15000", "glAccount": "27100", "docsPath": "/Shared/Loans/F&M", "loanType": "term"}]})
        self.assertEqual([c["glAccount"] for c in r.json()["created"]], ["27100"])
        d = self._settled().json()
        self.assertEqual(next(p for p in d["proposals"] if p["glAccount"] == "27100")["status"], "set_up")
        row = next(x for x in self._review()["loans"] if x["glAccount"] == "27100")
        self.assertEqual((row["docsPath"], row["loanType"], row["loanTypeGuessed"]), ("/Shared/Loans/F&M", "term", False))
        # A loan kept by hand is simply removed.
        self.loans.append({"id": "FLM", "loan_no": "M1", "kind": "external", "lender": "Hand", "entity_code": "15000", "gl_account": "", "balance_source": "manual", "balance": 5, "is_active": True})
        self.assertFalse(self.client.delete("/accounting/loans/FLM").json()["dismissed"])
        # A limited person cannot remove a loan outside their entities.
        self.loans.append({"id": "FL9", "loan_no": "9", "kind": "external", "lender": "SBA", "entity_code": "12000", "gl_account": "27300", "balance_source": "ledger", "balance": 0, "is_active": True})
        _as(LIMITED)
        self.assertEqual(self.client.delete("/accounting/loans/FL9").status_code, 404)

    def test_line_of_credit_is_typed_or_guessed_from_the_title(self):
        self.assertEqual(accounting_loans.guess_loan_type("City National Bank - Gr. FLP LOC"), "line_of_credit")
        self.assertEqual(accounting_loans.guess_loan_type("HELOC - Chase"), "line_of_credit")
        self.assertEqual(accounting_loans.guess_loan_type("Line of Credit"), "line_of_credit")
        self.assertEqual(accounting_loans.guess_loan_type("F&M Loan #6870", "F&M Bank"), "term")
        self.assertEqual(accounting_loans.loan_type_of({"loan_type": "line_of_credit"}, "F&M Loan"), ("line_of_credit", False))
        _as(EDITOR)
        row = self._review()["loans"][0]
        self.assertEqual((row["loanType"], row["lineOfCredit"], row["loanTypeGuessed"]), ("term", False, True))
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"loanType": "balloon"}).status_code, 400)
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"loanType": "line_of_credit"}).status_code, 200)
        row = self._review()["loans"][0]
        self.assertEqual((row["loanType"], row["lineOfCredit"], row["loanTypeGuessed"]), ("line_of_credit", True, False))
        db = database.SessionLocal()
        try:
            self.assertEqual(db.query(models.AuditLog).filter(models.AuditLog.action == "accounting_loan_changed", models.AuditLog.resource_id == "FL1").count(), 1)
        finally:
            db.close()

    def test_interest_share_matches_the_row(self):
        loans = [{"id": "A", "lender": "Alpha", "entity_code": "15000", "gl_account": "27100", "balance_source": "ledger", "is_active": True},
                 {"id": "B", "lender": "Beta", "entity_code": "15000", "gl_account": "27200", "balance_source": "ledger", "is_active": True}]
        tb = {"27100": {"title": "Loan A", "section": "liability", "opening": -300000, "debit": 0, "credit": 0, "closing": -300000},
              "27200": {"title": "Loan B", "section": "liability", "opening": -100000, "debit": 0, "credit": 0, "closing": -100000},
              "71900": {"title": "Interest Expense", "section": "expense", "opening": 0, "debit": 4000, "credit": 0, "closing": 4000}}
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, {}, {("15000", "period"): tb, ("15000", "t12"): tb}, NAMES)}
        self.assertEqual((rows["A"]["interestSource"], rows["A"]["interestShare"], rows["A"]["interestPaid"]), ("shared", 0.75, 3000.0))
        self.assertEqual((rows["B"]["interestShare"], rows["B"]["interestPaid"]), (0.25, 1000.0))

    def test_loans_by_entity_for_asset_management(self):
        _as(EDITOR)
        r = self.client.get("/accounting/loans/by-entity/15000?to=2026-09-30")
        self.assertEqual(r.status_code, 200, r.text)
        d = r.json()
        [loan] = d["loans"]
        self.assertEqual({k: loan[k] for k in ("lender", "loanNo", "balance", "ratePct", "maturity", "monthlyPayment", "dscr", "debtServiceT12", "docsPath")},
                         {"lender": "F&M Bank", "loanNo": "6870", "balance": 1252000.0, "ratePct": 6.1, "maturity": "2027-06-30", "monthlyPayment": 10000.0, "dscr": 2.2, "debtServiceT12": 120000.0, "docsPath": ""})
        self.assertEqual(d["totals"], {"loans": 1, "balance": 1252000.0, "monthlyPayment": 10000.0, "debtServiceT12": 120000.0})
        # The entity's own NOI over the same trailing twelve months (11/21/2026), the
        # figure the loan's DSCR is worked out from - and there with no loan at all.
        self.assertEqual((d["noiT12"], loan["dscr"]), (round(loan["dscr"] * 120000.0, 2), 2.2))
        none = self.client.get("/accounting/loans/by-entity/56000?to=2026-09-30").json()
        self.assertIn("noiT12", none)
        self.assertEqual(self.client.get("/accounting/loans/by-entity/56000").json()["loans"], [])
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/loans/by-entity/12000").status_code, 403)
        self.assertEqual(self.client.get("/accounting/loans/by-entity/15000?to=2026-09-30").status_code, 200)

    def test_term_suggestions_from_asset_management(self):
        """Rate and maturity typed on a property are offered for the loan that
        lacks them - to an accounting editor who may also see the property,
        inside their entities, and never saved by the read."""
        self.loans.append({"id": "FL2", "lender": "Wells Fargo", "entity_code": "15000", "gl_account": "27900", "balance_source": "ledger", "is_active": True})
        self.loans.append({"id": "FL3", "lender": "SBA", "entity_code": "12000", "gl_account": "27300", "balance_source": "ledger", "is_active": True})

        def sheet(lender, maturity, rate):
            return [{"group": "Debt", "fields": [{"label": "Lender", "value": lender}, {"label": "Maturity Date", "value": maturity}, {"label": "Interest Rate", "value": rate}]}]
        ids = ["ts-oak", "ts-sba", "ts-private", "ts-trash", "ts-unlinked"]
        db = database.SessionLocal()
        try:
            db.add(models.NexusGroup(id="grp-loans-test-assets", name="grp-loans-test-assets", allowed_modules="property-asset:viewer"))
            for em in (EDITOR, LIMITED):
                db.add(models.NexusGroupMember(group_id="grp-loans-test-assets", email=em))
            db.add(models.PropertyAsset(id="ts-oak", name="Oak Street", payload={"name": "Oak Street", "kind": "property", "entityCode": "15000", "snapshot": sheet("Wells Fargo Bank", "06/01/2031", "6.25%")}))
            db.add(models.PropertyAsset(id="ts-sba", name="Depot", payload={"name": "Depot", "kind": "property", "entityCode": "12000", "snapshot": sheet("SBA", "01/15/2030", "SOFR + 2.5")}))
            db.add(models.PropertyAsset(id="ts-private", name="Quiet Lot", payload={"name": "Quiet Lot", "kind": "property", "private": True, "entityCode": "15000", "snapshot": sheet("Wells Fargo", "12/31/2040", "9%")}))
            db.add(models.PropertyAsset(id="ts-trash", name="Gone", payload={"name": "Gone", "kind": "property", "deleted": True, "entityCode": "15000", "snapshot": sheet("Wells Fargo", "12/31/2041", "8%")}))
            db.add(models.PropertyAsset(id="ts-unlinked", name="No Entity", payload={"name": "No Entity", "kind": "property", "snapshot": sheet("Wells Fargo", "12/31/2042", "7%")}))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        try:
            _as(EDITOR)
            r = self.client.get("/accounting/loans/term-suggestions?month=2026-09")
            self.assertEqual(r.status_code, 200, r.text)
            d = r.json()
            self.assertTrue(d["assets"])
            # FL1 has its terms already; the private, trashed and unlinked properties never count;
            # an index plus a spread is not a rate.
            self.assertEqual(d["suggestions"], [
                {"loanId": "FL3", "propertyId": "ts-sba", "propertyName": "Depot", "why": "lender", "maturity": "2030-01-15"},
                {"loanId": "FL2", "propertyId": "ts-oak", "propertyName": "Oak Street", "why": "lender", "maturity": "2031-06-01", "ratePct": 6.25},
            ])
            self.assertEqual(self.saves, [])
            # Limited to entity 15000: the loan of 12000 is not theirs to hear about.
            _as(LIMITED)
            self.assertEqual([o["loanId"] for o in self.client.get("/accounting/loans/term-suggestions?month=2026-09").json()["suggestions"]], ["FL2"])
            # A viewer cannot change a loan, so is not offered terms for one.
            _as(VIEWER)
            self.assertEqual(self.client.get("/accounting/loans/term-suggestions").status_code, 403)
            # No Asset Management access: the question is answered, with nothing to offer.
            db = database.SessionLocal()
            try:
                db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id == "grp-loans-test-assets").delete()
                db.commit()
            finally:
                db.close()
            cache.module_grants.invalidate()
            _as(EDITOR)
            self.assertEqual(self.client.get("/accounting/loans/term-suggestions?month=2026-09").json(), {"assets": False, "suggestions": []})
        finally:
            db = database.SessionLocal()
            try:
                db.query(models.PropertyAsset).filter(models.PropertyAsset.id.in_(ids)).delete(synchronize_session=False)
                db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id == "grp-loans-test-assets").delete()
                db.query(models.NexusGroup).filter(models.NexusGroup.id == "grp-loans-test-assets").delete()
                db.commit()
            finally:
                db.close()
            cache.module_grants.invalidate()

    def test_what_secures_a_loan(self):
        """Neil, 12/31/2026: the borrower, then "the assets that are collateralized"."""
        ids = ["cl-main", "cl-parcel", "cl-private", "cl-other"]
        db = database.SessionLocal()
        try:
            db.add(models.NexusGroup(id="grp-loans-test-assets", name="grp-loans-test-assets", allowed_modules="property-asset:viewer"))
            db.add(models.NexusGroupMember(group_id="grp-loans-test-assets", email=EDITOR))
            for i, name, more in (("cl-main", "Oak Street Storage", {"entityCode": "15000"}), ("cl-parcel", "344331002", {"entityCode": "15000"}),
                                  ("cl-private", "Quiet House", {"entityCode": "15000", "private": True}), ("cl-other", "Depot", {"entity": "Somebody Else LLC"})):
                db.add(models.PropertyAsset(id=i, name=name, payload={"name": name, "kind": "property", **more}))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()

        def row(email=EDITOR):
            _as(email)
            return next(r for r in self.client.get("/accounting/loans/review?from=2026-09-01&to=2026-09-30").json()["loans"] if r["id"] == "FL1")

        def put(value, email=EDITOR):
            _as(email)
            return self.client.put("/accounting/loans/FL1", json={"collateral": value}).status_code
        try:
            # Nobody has said: what the borrower owns is offered - never a parcel number, never a private asset.
            r = row()
            self.assertEqual((r["collateral"], r["collateralRecorded"], [p["name"] for p in r["collateralSuggested"]]), ([], False, ["Oak Street Storage"]))
            self.assertEqual(row(VIEWER)["collateralSuggested"], [])               # no Asset Management: nothing offered
            _as(EDITOR)
            said = self.client.put("/accounting/loans/FL1", json={"collateral": ["cl-main", "cl-other"]}).json()["collateral"]
            r = row()
            self.assertEqual(said, {k: r[k] for k in ("collateral", "collateralRecorded", "collateralHidden", "collateralSuggested")})   # the save answers what the list will say
            self.assertEqual(([p["name"] for p in r["collateral"]], r["collateral"][0]["open"], r["collateralRecorded"], r["collateralSuggested"]), (["Oak Street Storage", "Depot"], True, True, []))
            self.assertEqual(row(VIEWER)["collateral"][0], {"id": "cl-main", "name": "Oak Street Storage", "kind": "property", "detail": "", "open": False})   # its name is the loan's; no link
            self.assertEqual(put(["cl-private"]), 400)      # could not have picked it
            self.assertEqual(put(["nope"]), 400)
            self.assertEqual(put(["cl-main"], VIEWER), 403)
            # A private asset is counted, never named, and a save by someone who cannot see it keeps it.
            db = database.SessionLocal()
            db.get(models.AccountingLoanSetting, "FL1").collateral = ["cl-main", "cl-private"]
            db.commit()
            db.close()
            r = row()
            self.assertEqual(([p["name"] for p in r["collateral"]], r["collateralHidden"]), (["Oak Street Storage"], 1))
            self.assertNotIn("Quiet House", str(r))
            self.assertEqual(put(["cl-other"]), 200)
            self.assertEqual(([p["name"] for p in row()["collateral"]], row()["collateralHidden"]), (["Depot"], 1))
            # The last one they can see unticked: the private one stays (it was dropped without a word).
            self.assertEqual(put(None), 200)
            self.assertEqual((row()["collateral"], row()["collateralHidden"], row()["collateralRecorded"]), ([], 1, True))
            db = database.SessionLocal()
            db.get(models.AccountingLoanSetting, "FL1").collateral = ["cl-main"]
            db.commit()
            db.close()
            self.assertEqual(put(None), 200)
            self.assertFalse(row()["collateralRecorded"])
        finally:
            db = database.SessionLocal()
            try:
                db.query(models.PropertyAsset).filter(models.PropertyAsset.id.in_(ids)).delete(synchronize_session=False)
                db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id == "grp-loans-test-assets").delete()
                db.query(models.NexusGroup).filter(models.NexusGroup.id == "grp-loans-test-assets").delete()
                db.commit()
            finally:
                db.close()
            cache.module_grants.invalidate()

    def test_a_vehicle_secures_a_loan(self):
        """Neil, 12/31/2026: "a vehicle loan with the vehicle as collateral - not just a property asset"."""
        ids = ["cv-car", "cv-lift", "cv-private"]
        db = database.SessionLocal()
        try:
            for i, name, more in (("cv-car", "Kia", {"kind": "vehicle", "make": "Kia", "model": "Sorento", "yearBuilt": "2025", "vin": "TESTVIN0000123456", "entity": "A Person"}),
                                  ("cv-lift", "CAT Forklift", {"kind": "equipment", "serialNumber": "SN00012345"}),
                                  ("cv-private", "Quiet Car", {"kind": "vehicle", "private": True})):
                db.add(models.PropertyAsset(id=i, name=name, payload={"name": name, **more}))
            db.commit()
            _as(VIEWER)
            self.assertEqual(self.client.get("/accounting/loans/collateral-choices").status_code, 403)
            _as(EDITOR)
            got = self.client.get("/accounting/loans/collateral-choices").json()["assets"]
            self.assertEqual([(a["id"], a["kind"], a["detail"]) for a in got if a["id"] in ids],
                             [("cv-car", "vehicle", "2025 Sorento, VIN ending 123456"), ("cv-lift", "equipment", "serial number ending 012345")])
            self.assertEqual(self.client.put("/accounting/loans/FL1", json={"collateral": ["cv-private"]}).status_code, 400)
            r = self.client.put("/accounting/loans/FL1", json={"collateral": ["cv-car", "cv-lift"]})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual([(a["id"], a["kind"]) for a in r.json()["collateral"]["collateral"]], [("cv-car", "vehicle"), ("cv-lift", "equipment")])
            # A ticket's property is still a property.
            self.assertFalse([p for p in self.client.get("/ticket-properties").json()["properties"] if p["id"] in ids])
            self.assertEqual(self.client.put("/accounting/loans/FL1", json={"collateral": None}).status_code, 200)
        finally:
            db.query(models.PropertyAsset).filter(models.PropertyAsset.id.in_(ids)).delete(synchronize_session=False)
            db.commit()
            db.close()

    def test_a_vehicle_loan_is_offered_its_vehicle_never_the_house(self):
        import loan_collateral as lc
        car = lambda i, make, owner: {"id": i, "name": i, "kind": "vehicle", "make": make, "owner": owner, "entityCode": "", "loanNumber": ""}   # noqa: E731
        props = [{"id": "house", "name": "House", "kind": "property", "owner": "Pat & Sam Rivera", "entityCode": "", "loanNumber": ""},
                 car("y", "Tesla", "Pat & Sam Rivera"), car("x", "Tesla", "Lee & Dana Chen"), car("kia", "Kia", "Alex & Robin Hale"),
                 car("h1", "Honda", "One"), car("h2", "Honda", "Two"), {**car("trailer", "Wells", "Pat & Sam Rivera"), "kind": "equipment"}]

        def got(entity, title, lender="First Bank", **more):
            return [p["id"] for p in lc.suggest({"kind": "external", "entityName": entity, "glTitle": title, "lender": lender, **more}, props)]
        me = "(G) Pat & Sam Rivera"
        self.assertEqual(got(me, "First Bank - Tesla Loan-0001"), ["y"])
        self.assertEqual(got("(G) Sample Services, Inc.", "Kia Financial Services"), ["kia"])      # a person's car on a company's loan
        self.assertEqual(got("Sample Services", "Honda loan"), [])                                  # two of them: nothing is guessed
        self.assertEqual(got(me, "Auto Loan 11"), ["y"])
        self.assertEqual(got(me, "Some Bank - 0002"), ["house"])
        self.assertEqual(got(me, "Mortgage", "Wells Fargo"), ["house"])                                 # a trailer's make is not read
        self.assertEqual(got(me, "First Bank - Tesla Loan", lineOfCredit=True), [])

    def test_which_properties_a_borrower_is_offered(self):
        import loan_collateral as lc
        props = [{"id": "s", "name": "Storage, Valley (South)", "owner": "Greens Valley Center, LL", "entityCode": "", "loanNumber": ""},
                 {"id": "n", "name": "Storage, Valley (North)", "owner": "Greens Valley Center, LLC.", "entityCode": "", "loanNumber": ""},
                 {"id": "e", "name": "Storage, Valley (East)", "owner": "Valley Center Inv1, LLC.", "entityCode": "", "loanNumber": ""},
                 {"id": "m", "name": "Medi-Center", "owner": "Gurudev Family Limited Partnership", "entityCode": "", "loanNumber": "901023871-7"},
                 {"id": "k", "name": "Mammoth", "owner": "Gurudev Family LP", "entityCode": "", "loanNumber": ""}]

        def got(**loan):
            return [p["id"] for p in lc.suggest({"kind": "external", "loanNo": "", **loan}, props)]
        self.assertEqual(got(entityName="(G) Greens Valley Center, LLC."), ["s", "n"])
        self.assertEqual(got(entityName="(G) Gurudev Family Limited Partnership"), ["m", "k"])
        self.assertEqual(got(entityName="(G) Gurudev Family Limited Partnership", loanNo="90-102-3871-7"), ["m"])      # the loan number settles it
        self.assertEqual(got(entityName="(G) Greens Valley Center, LLC.", kind="given"), [])
        self.assertEqual(got(entityName="(G) Greens Valley Center, LLC.", lineOfCredit=True), [])
        self.assertEqual(got(entityName=""), [])

    def test_noi_per_entity_annualized(self):
        _as(EDITOR)
        d = self.client.get("/accounting/loans/noi?entities=15000&from=2026-01-01&to=2026-06-30").json()
        e = d["entities"]["15000"]
        # Jan-Jun 2026: 6 x (25,000 rent - 3,000 repairs); interest left out.
        self.assertEqual((e["noi"], d["days"]), (132000.0, 181))
        self.assertEqual(e["annualized"], round(132000 * 365 / 181, 2))
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/loans/noi?entities=12000").status_code, 403)

    def test_scans_are_per_caller(self):
        _as(EDITOR)
        self.assertEqual(self._settled().status_code, 200)
        _as(LIMITED)
        self.assertEqual(self.client.get(URL).status_code, 202)

    def test_bad_dates(self):
        _as(EDITOR)
        self.assertEqual(self.client.get("/accounting/loans/review?month=2026-13").status_code, 400)
        self.assertEqual(self.client.get("/accounting/loans/review?from=2026-09-31&to=2026-09-30").status_code, 400)
        self.assertEqual(self.client.get("/accounting/loans/proposals?month=Sept").status_code, 400)

    # ── The review of 12/31/2026 ─────────────────────────────────────────────
    def _rows_by_id(self, url="/accounting/loans/review?from=2026-09-01&to=2026-09-30"):
        return {r["id"]: r for r in self.client.get(url).json()["loans"]}

    def test_a_save_is_read_back_past_the_shared_copy(self):
        """The shared copy of the loans (acct_store) outlived a save: the old rate for ten minutes, and one account set up twice."""
        import tempfile
        real_dir, seen = acct_store.DIR, acct_store._seen
        with tempfile.TemporaryDirectory() as d:
            acct_store.DIR = d
            accounting_dashboard._get = self._dash          # the real cached read, over the fake accounting app
            try:
                acct_store.set_version("v1")
                acct_store._seen = (0.0, {})
                _as(EDITOR)
                self.assertEqual(self._rows_by_id()["FL1"]["ratePct"], 6.1)
                r = self.client.put("/accounting/loans/FL1", json={"ratePct": 7.25})
                self.assertEqual(r.status_code, 200, r.text)
                self.assertEqual(self._rows_by_id()["FL1"]["ratePct"], 7.25)
                self.assertEqual(self.client.delete("/accounting/loans/FL1").status_code, 200)
                self.assertNotIn("FL1", self._rows_by_id())
            finally:
                acct_store.DIR, acct_store._seen = real_dir, seen

    def test_a_save_answers_what_the_list_will_say(self):
        _as(EDITOR)
        body = {"ratePct": 0, "maturity": "2031-01-31", "monthlyPayment": 1200.5, "covenantMin": 1.25, "docsPath": "/Shared/Loans/FM", "loanOfficer": {"name": "Sam", "phone": "", "email": ""}}
        out = self.client.put("/accounting/loans/FL1", json=body).json()
        row = self._rows_by_id()["FL1"]
        self.assertEqual(out["loan"], {k: row[k] for k in out["loan"]})
        self.assertEqual((out["loan"]["ratePct"], out["loan"]["maturity"], out["loan"]["covenantTyped"], out["ledger"]), (0.0, "2031-01-31", True, True))       # the payment moves the DSCR
        self.assertFalse(self.client.put("/accounting/loans/FL1", json={"ratePct": 6.5, "maturity": "2032-01-31"}).json()["ledger"])
        self.assertTrue(self.client.put("/accounting/loans/FL1", json={"interestAccount": "71100"}).json()["ledger"])
        # The wired account is said even when a vendor is what the interest is read from.
        self.client.put("/accounting/loans/FL1", json={"vendorId": "V-FM"})
        row = self._rows_by_id()["FL1"]
        self.assertEqual((row["interestSource"], row["interestAccountWired"]), ("vendor", "71100"))

    def test_a_blank_entity_never_reads_every_companys_ledger(self):
        db = database.SessionLocal()
        db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=LIMITED, module_id="accounting", scope_type="ledger", scope_id="56000"))
        db.commit()
        db.close()
        _as(LIMITED)
        for q in ("entity=", "entity=%20"):
            self.calls.clear()
            self.assertEqual(self.client.get(f"/accounting/loans/accounts?{q}&to=2026-09-30").status_code, 400)
            self.assertEqual([c for c in self.calls if c[0].endswith("/trial-balance")], [])
        self.assertEqual(self.client.get("/accounting/loans/accounts?entity=12000&to=2026-09-30").status_code, 403)

    def test_a_figure_out_of_reach_is_refused(self):
        _as(EDITOR)
        for raw in ('{"originalPrincipal": 1e999}', '{"creditLimit": 1e999}', '{"ratePct": 625}', '{"ratePct": NaN}', '{"covenantMin": -1}'):
            r = self.client.put("/accounting/loans/FL1", content=raw, headers={"content-type": "application/json"})
            self.assertEqual(r.status_code, 400, raw)
        self.assertEqual(self.saves, [])
        self.assertEqual(self.client.get("/accounting/loans/review?from=2026-09-01&to=2026-09-30").status_code, 200)

    def test_a_repeated_add_is_one_loan(self):
        _as(EDITOR)
        body = {"id": str(uuid.uuid4()), "lender": "Aunt May", "entityCode": "15000", "balance": 100}
        try:
            self.assertEqual([self.client.post("/accounting/loans/manual", json=body).status_code for _ in range(2)], [201, 201])
            self.assertEqual(len([l for l in self.loans if l["lender"] == "Aunt May"]), 1)
            self.assertEqual(self.client.post("/accounting/loans/manual", json={**body, "entityCode": "56000"}).status_code, 409)   # never over another entity's loan
        finally:
            db = database.SessionLocal()
            db.query(models.AccountingLoanSetting).filter(models.AccountingLoanSetting.loan_id == body["id"]).delete()
            db.commit()
            db.close()
        # From the Ledger: another worker's list still lacks the account, the fresh read has it.
        self.stale_loans = []
        r = self.client.post("/accounting/loans/create", json={"asof": "2026-09-30", "items": [{"entityCode": "15000", "glAccount": "27100"}]})
        self.assertEqual((r.json()["created"], [x["why"] for x in r.json()["skipped"]]), ([], ["already set up"]))

    def test_no_answer_says_it_may_have_saved(self):
        def drop(body):
            raise httpx.ReadTimeout("slow")
        accounting_dashboard._post_sync = drop
        _as(EDITOR)
        r = self.client.put("/accounting/loans/FL1", json={"ratePct": 5})
        self.assertEqual(r.status_code, 424)
        self.assertIn("may or may not have been saved", r.json()["detail"])

    def test_an_unread_ledger_has_no_noi(self):
        good = accounting._acct_get

        async def fail(path, params):
            if path.endswith("/trial-balance"):
                raise HTTPException(status_code=424, detail="closed")
            return await good(path, params)
        accounting._acct_get = fail
        _as(VIEWER)
        d = self.client.get("/accounting/loans/noi?entities=15000&to=2026-09-30").json()
        self.assertEqual((d["entities"]["15000"]["noi"], d["entities"]["15000"]["annualized"], len(d["notes"])), (None, None, 1))

    def test_the_minimum_is_judged_before_rounding(self):
        loans = [{"id": "A", "entity_code": "1", "gl_account": "271", "balance_source": "ledger", "kind": "external", "lender": "B", "covenant_min": 1.35}]
        tb = {"271": {"title": "B Loan", "section": "liability", "opening": 0, "debit": 100000.0, "credit": 0, "closing": -500000.0},
              "400": {"title": "Rent", "section": "revenue", "opening": 0, "debit": 0, "credit": 134600.0, "closing": -134600.0}}
        row = accounting_loans.review_rows(loans, {}, {("1", "period"): tb, ("1", "t12"): tb}, {})[0]
        self.assertEqual((row["dscr"], row["belowCovenant"]), (1.35, True))

    def test_dscr_counts_interest_and_regular_principal(self):
        """Neil, 12/31/2026: a payoff, a credit line paid down and a loan with nothing on the ledger."""
        def acct(gl, owed, debit, credit=0.0, title="Loan"):
            return {gl: {"title": title, "section": "liability", "opening": -(owed + debit - credit), "debit": debit, "credit": credit, "closing": -owed}}

        def run(noi_, loans, *accts, interest=0.0, settings=None):
            tb = {"400": {"title": "Rent", "section": "revenue", "opening": 0, "debit": 0, "credit": noi_, "closing": -noi_}}
            if interest:
                tb["626"] = {"title": "Interest Expense", "section": "expense", "opening": 0, "debit": interest, "credit": 0, "closing": interest}
            for a in accts:
                tb.update(a)
            rows = accounting_loans.review_rows([{"id": gl, "lender": gl, "entity_code": "1", "gl_account": gl, "balance_source": "ledger", "kind": "external", "monthly_pi": pay, "is_active": True}
                                                 for gl, pay in loans], settings or {}, {("1", "period"): tb, ("1", "t12"): tb}, {})
            r = next(x for x in rows if not x["closed"])
            return r["dscr"], r["entityDebtServiceT12"], [(n["lender"], n["why"], n["amount"]) for n in r["dscrNotes"]]

        # An ordinary loan is what was paid, to the cent - an odd cent or a thirteenth payment in the window is no payoff.
        self.assertEqual(run(200000, [("271", 8333.33)], acct("271", 900000, 40000), interest=60000), (2.0, 100000.0, []))
        # Refinanced: the old loan's payoff is not a payment.
        self.assertEqual(run(1000000, [("271", 10000), ("272", 10000)], acct("271", 0, 5020000), acct("272", 5000000, 20000, 5020000), interest=60000)[2], [("271", "payoff", 4900000.0)])
        # ... and with no payment typed on it, none of its principal can be told from the payoff.
        self.assertEqual(run(1000000, [("271", 0), ("272", 10000)], acct("271", 0, 5020000), acct("272", 5000000, 20000, 5020000), interest=60000), (12.5, 80000.0, [("271", "payoff", 5020000.0)]))
        # A line paid down and drawn again (Greens Family LP: 0.15x became 2.52x).
        line = {"270": {"loan_type": "line_of_credit"}}
        self.assertEqual(run(300000, [("270", 0)], acct("270", 230000, 492002.47, 715000), interest=30000, settings=line), (10.0, 30000.0, [("270", "line", 492002.47)]))
        # Nothing on the ledger: the typed payment, else it is said not to be counted.
        self.assertEqual(run(480000, [("271", 20000)], acct("271", 900000, 0)), (2.0, 240000.0, [("271", "typed", 240000.0)]))
        self.assertEqual(run(480000, [("271", 0)], acct("271", 900000, 0)), (None, 0.0, [("271", "unknown", 0.0)]))

    def test_none_found_in_an_old_period_does_not_hide_the_original_principal(self):
        _as(EDITOR)
        real = accounting._acct_get

        async def empty(path, params):
            return {"ok": True, "total": 0, "rows": []} if path.endswith("/search") else await real(path, params)
        accounting._acct_get = empty
        self.assertIsNone(self._rows_by_id("/accounting/loans/review?from=2019-09-01&to=2019-09-30")["FL1"]["originalPrincipal"])
        accounting._acct_get = real
        self.assertIsNotNone(self._rows_by_id()["FL1"]["originalPrincipal"])

    # ── Oct 22 (Charmi): GL Code vs Loan #, vendor wiring, the scan ─────────
    def test_gl_code_and_the_real_loan_number(self):
        _as(EDITOR)
        self.loans[0]["loan_no"] = "27100"          # set up from the ledger: the account stood in for a number
        [row] = self._review()["loans"]
        self.assertEqual((row["loanNo"], row["glCode"], row["loanNoStored"]), ("", "27100", "27100"))
        r = self.client.put("/accounting/loans/FL1", json={"loanNumber": " 4410-0012 "})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.saves, [])             # kept by Nexus: the fin_loans row is not rewritten
        [row] = self._review()["loans"]
        self.assertEqual((row["loanNo"], row["loanNumber"], row["glCode"]), ("4410-0012", "4410-0012", "27100"))
        # A number fin_loans already had (typed in Data > Loans, or a manual loan) still shows.
        self.client.put("/accounting/loans/FL1", json={"loanNumber": ""})
        self.loans[0]["loan_no"] = "6870"
        accounting_dashboard._CACHE.clear()
        self.assertEqual(self._review()["loans"][0]["loanNo"], "6870")

    def test_vendor_wiring_reads_that_vendors_lines_only(self):
        loans = [{"id": "A", "lender": "Pacific Premier", "entity_code": "15000", "gl_account": "26100", "balance_source": "ledger", "is_active": True},
                 {"id": "B", "lender": "Golden 1", "entity_code": "15000", "gl_account": "26200", "balance_source": "ledger", "is_active": True}]
        # One interest account (62601) shared by both loans; A's payments go
        # whole to interest through its vendor's bills, and a year-end reclass
        # (no vendor) moved principal out of interest - the negative month.
        whole = {"26100": {"title": "Calle Boveda - Pacific Premier - 4410", "section": "liability", "opening": -3000000, "debit": 0, "credit": 0, "closing": -3000000},
                 "26200": {"title": "Golden 1 - 5860", "section": "liability", "opening": -1000000, "debit": 0, "credit": 0, "closing": -1000000},
                 "62601": {"title": "Interest Expense", "section": "expense", "opening": 0, "debit": 20000, "credit": 25000, "closing": -5000}}
        vend = {"26100": {"title": "Calle Boveda - Pacific Premier - 4410", "section": "liability", "opening": 0, "debit": 6000, "credit": 0, "closing": 6000},
                "62601": {"title": "Interest Expense", "section": "expense", "opening": 0, "debit": 15000, "credit": 0, "closing": 15000}}
        tbs = {("15000", "period"): whole, ("15000", "t12"): whole}
        before = {r["id"]: r for r in accounting_loans.review_rows(loans, {}, tbs, NAMES)}
        self.assertEqual((before["A"]["interestSource"], before["A"]["interestPaid"], before["A"]["principalPaid"]), ("shared", -3750.0, 0.0))
        settings = {"A": {"vendor_id": "V-PPB", "vendor_name": "Pacific Premier Bank"}}
        vtbs = {("15000", "V-PPB", "period"): vend, ("15000", "V-PPB", "t12"): vend}
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, settings, tbs, NAMES, vtbs=vtbs)}
        a = rows["A"]
        self.assertEqual((a["interestSource"], a["interestPaid"], a["principalPaid"], a["debtService"], a["interestShare"]), ("vendor", 15000.0, 6000.0, 21000.0, 1.0))
        self.assertEqual((a["vendorId"], a["vendorName"], a["balance"]), ("V-PPB", "Pacific Premier Bank", 3000000.0))    # the balance is the whole account's
        # The loan with no vendor gets what A's lines leave on the account, never below zero (Neil, 12/31/2026: a dollar of
        # interest once). The rest is -20,000 here - A's own year-end reclass - so nothing is B's.
        self.assertEqual((rows["B"]["interestPaid"], rows["B"]["interestNotVendors"]), (0.0, ["V-PPB"]))
        whole["62601"] = {**whole["62601"], "credit": 0, "closing": 20000}
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, settings, tbs, NAMES, vtbs=vtbs)}
        self.assertEqual((rows["A"]["interestPaid"], rows["B"]["interestPaid"], rows["B"]["entityDebtServiceT12"]), (15000.0, 5000.0, 26000.0))
        # Two loans of ONE vendor on the account split its lines; they each took them whole.
        both = {**settings, "B": {"vendor_id": "V-PPB"}}
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, both, tbs, NAMES, vtbs=vtbs)}
        self.assertEqual((rows["A"]["interestPaid"], rows["B"]["interestPaid"], rows["A"]["interestShare"]), (11250.0, 3750.0, 0.75))
        # The vendor read failed: today's figures, flagged.
        rows = {r["id"]: r for r in accounting_loans.review_rows(loans, settings, tbs, NAMES, vtbs={("15000", "V-PPB", "period"): None, ("15000", "V-PPB", "t12"): None})}
        self.assertEqual((rows["A"]["interestSource"], rows["A"]["vendorUnread"]), ("shared", True))

    def test_vendor_wiring_end_to_end(self):
        _as(EDITOR)
        self.assertEqual(self.client.put("/accounting/loans/FL1", json={"vendorId": "bad;id"}).status_code, 400)
        r = self.client.put("/accounting/loans/FL1", json={"vendorId": "V-FM", "vendorName": "F&M Bank"})
        self.assertEqual(r.status_code, 200, r.text)
        self.calls.clear()
        [row] = self._review()["loans"]
        vendor_reads = [c[1] for c in self.calls if c[0].endswith("/reports/buckets")]
        self.assertFalse([c for c in self.calls if c[0].endswith("/trial-balance") and c[1].get("vendor")])   # it adds up the vendor's whole past
        self.assertEqual(sorted((c["location"], c["vendor"]) for c in vendor_reads), [("15000", "V-FM"), ("15000", "V-FM")])
        self.assertEqual((row["vendorId"], row["vendorName"], row["interestSource"]), ("V-FM", "F&M Bank", "vendor"))
        self.client.put("/accounting/loans/FL1", json={"vendorId": ""})
        [row] = self._review()["loans"]
        self.assertEqual((row["vendorId"], row["vendorName"], row["interestSource"]), ("", "", "matched"))

    def test_a_vendor_read_the_ledger_stops_is_read_in_halves(self):
        """12/31/2026: "Not read this time" on loans whose vendor reads passed the ledger's 8 seconds."""
        _as(EDITOR)
        self.client.put("/accounting/loans/FL1", json={"vendorId": "V-FM", "vendorName": "F&M Bank"})
        whole = self._review()
        accounting._ACCT_CACHE.clear()
        self.calls.clear()
        self.ledger_stops = lambda p: (date.fromisoformat(p["to"]) - date.fromisoformat(p["from"])).days > 200
        halved = self._review()
        reads = sorted((c[1]["from"], c[1]["to"]) for c in self.calls if c[0].endswith("/reports/buckets"))
        self.assertGreater(len(reads), 2)
        self.assertEqual((halved["notes"], halved["loans"][0]["vendorUnread"]), ([], False))
        start, end = whole["trailingFrom"], whole["to"]
        pieces = [r for r in reads if r[0] == start and r[1] < end] + [r for r in reads if r[0] > start and r[1] == end and (date.fromisoformat(end) - date.fromisoformat(r[0])).days > 100]
        self.assertEqual(len(pieces), 2)                                     # the twelve months, in two parts with no day lost or read twice
        self.assertEqual(date.fromisoformat(pieces[1][0]) - date.fromisoformat(pieces[0][1]), timedelta(days=1))
        # Nothing answers: the loan says so, in words that fit and with American dates.
        accounting._ACCT_CACHE.clear()
        self.ledger_stops = lambda p: True
        failed = self._review()
        self.assertTrue(failed["loans"][0]["vendorUnread"])
        self.assertIn("The ledger is busy", failed["notes"][0])
        self.assertNotRegex(" ".join(failed["notes"]), r"\d{4}-\d{2}-\d{2}")

    def test_vendor_list_for_a_loan(self):
        _as(EDITOR)
        real = accounting._acct_get

        async def with_facets(path, params):
            if path.endswith("/search"):
                self.calls.append((path, dict(params)))
                v = {"27100": [{"code": "V-FM", "name": "F&M Bank", "lines": 12}], "71100": [{"code": "V-FM", "name": "F&M Bank", "lines": 12}, {"code": "V-X", "name": "Other", "lines": 1}]}
                return {"ok": True, "total": 0, "rows": [], "facets": {"vendors": v.get(params.get("account"), [])}}
            return await real(path, params)
        accounting._acct_get = with_facets
        r = self.client.get("/accounting/loans/vendors?entity=15000&accounts=27100,71100&to=2026-09-30")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([(v["code"], v["lines"], v["accounts"]) for v in r.json()["vendors"]], [("V-FM", 24, ["27100", "71100"]), ("V-X", 1, ["71100"])])
        self.assertTrue(all(c[1].get("location") == "15000" for c in self.calls if c[0].endswith("/search")))
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/loans/vendors?entity=12000").status_code, 403)

    def test_long_term_debt_range_is_loans_by_number(self):
        # "Not all loans show": a mortgage titled only with its property and a
        # lender the name list does not know was never proposed.
        self.assertEqual(self.classify("Calle Boveda - Pacific Premier - 4410", "26031")["kind"], "external")
        self.assertEqual(self.classify("Toyota Motor Credit - Tacoma", "27012")["kind"], "external")
        self.assertEqual(self.classify("Long-Term Debt - Calle Boveda", "25500")["kind"], "external")
        self.assertIsNone(self.classify("Accounts Payable - Retention", "26900"))
        self.assertIsNone(self.classify("Current Portion of Long-Term Debt", "26990"))
        self.assertIsNone(self.classify("Pacific Premier - 4410", "24100"))       # below the range: still needs a loan word

    @staticmethod
    def classify(title, code):
        return accounting_loans.classify_loan_account("liability", code, title, NAMES, "15000")

    def test_not_configured_is_503(self):
        _as(EDITOR)
        accounting._acct_get = self._get
        accounting._ACCT_BASE = ""
        r = self.client.get(REVIEW)
        self.assertEqual(r.status_code, 503)
        self.assertIn("not configured", r.json()["detail"])


if __name__ == "__main__":
    unittest.main()
