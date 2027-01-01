"""The Investor Relations dashboard after the code review of 01/01/2027.

Pins: unfunded is worked out one commitment at a time and the percent called is
of the commitments counted; a fully paid call never takes one of the five
places; a total loss is -100% in the average, and the reads do not grow with
the positions; an issued distribution says what was paid; the investor count is
people with capital in; the sample count leaves out a deal linked to Intacct;
the live totals count an entity inside another once, name what could not be
read, and a timeout on one never takes the rest down.

Run: python -m pytest test_investor_dashboard.py -q
"""
import asyncio
import os
import tempfile
import unittest

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ.pop("ANTHROPIC_API_KEY", None)

import httpx  # noqa: E402
from sqlalchemy import event  # noqa: E402

import database  # noqa: E402
import models as M  # noqa: E402
from routers import accounting  # noqa: E402
from routers import investor_books as B  # noqa: E402
from routers import investor_relations as R  # noqa: E402

SUPER = {"email": "super@example.com", "level": 5}
MANAGER = {"email": "manager@example.com", "level": 3}


class Dash(unittest.TestCase):
    def setUp(self):
        M.Base.metadata.drop_all(bind=database.engine)
        M.Base.metadata.create_all(bind=database.engine)
        self.db = database.SessionLocal()
        self.n = 0

    def tearDown(self):
        self.db.close()

    def add(self, model, **kw):
        self.n += 1
        row = model(id=f"x{self.n}", **kw)
        self.db.add(row)
        self.db.commit()
        return row.id

    def commit(self, fund, who, amount, status="active"):
        self.add(M.IrCommitment, fund_id=fund, investor_id=who, commitment_amount=amount, status=status)

    def paid(self, fund, who, amount, day="2025-01-01"):
        self.add(M.IrCapitalCallAllocation, call_id="c0", fund_id=fund, investor_id=who, amount=amount, paid_amount=amount, status="paid", paid_date=day)

    def read(self, user=SUPER):
        return R.get_dashboard(user=user, db=self.db)

    def test_unfunded_and_percent_called(self):
        f = self.add(M.IrFund, name="One", status="active")
        self.commit(f, "a", 100)
        self.commit(f, "b", 100)
        self.commit(f, "gone", 500, status="withdrawn")
        self.paid(f, "a", 150)          # paid in more than committed: covers nobody else
        self.paid(f, "b", 20)
        self.paid(f, "gone", 400)       # a withdrawn commitment's capital is not of these commitments
        d = self.read()
        self.assertEqual((d["totalCommitted"], d["totalCalled"], d["totalUnfunded"], d["calledPct"]), (200, 570, 80, 85.0))
        self.assertEqual(d["investorCount"], 3)

    def test_a_paid_call_takes_no_place(self):
        f = self.add(M.IrFund, name="One", status="active")
        for i in range(7):
            c = self.add(M.IrCapitalCall, fund_id=f, title=f"Call {i}", status="issued", due_date=f"2026-0{i + 1}-01", total_amount=10)
            self.add(M.IrCapitalCallAllocation, call_id=c, fund_id=f, investor_id="a", amount=10, paid_amount=10 if i < 5 else 0, status="paid" if i < 5 else "pending")
        self.assertEqual([c["title"] for c in self.read()["upcomingCapitalCalls"]], ["Call 5", "Call 6"])

    def test_a_total_loss_counts_and_the_reads_do_not_grow(self):
        def count():
            seen = []

            def on(conn, cur, sql, *a):
                seen.append(sql)
            event.listen(database.engine, "before_cursor_execute", on)
            try:
                return self.read(), len(seen)
            finally:
                event.remove(database.engine, "before_cursor_execute", on)
        f = self.add(M.IrFund, name="One", status="exited")
        self.commit(f, "won", 100)
        self.commit(f, "lost", 100)
        self.paid(f, "won", 100)
        self.paid(f, "lost", 100)
        self.add(M.IrDistributionAllocation, distribution_id="d0", fund_id=f, investor_id="won", amount=120, status="paid", paid_date="2026-01-01")
        d, few = count()
        self.assertEqual((d["avgIrrPct"], d["avgMoic"]), (-40.0, 0.6))
        for i in range(10):
            self.commit(f, f"m{i}", 100)
            self.paid(f, f"m{i}", 100)
        self.assertEqual(count()[1], few)

    def test_an_issued_distribution_says_what_was_paid(self):
        f = self.add(M.IrFund, name="One", status="active")
        d = self.add(M.IrDistribution, fund_id=f, title="Q4", status="issued", distribution_date="2026-12-01", total_amount=100)
        for who, st in (("a", "paid"), ("b", "pending")):
            self.add(M.IrDistributionAllocation, distribution_id=d, fund_id=f, investor_id=who, amount=50, status=st)
        row = self.read()["recentDistributions"][0]
        self.assertEqual((row["status"], row["paidAmount"]), ("issued", 50.0))

    def test_sample_data_and_who_has_capital_in(self):
        self.add(M.IrFund, name=R.SAMPLE_FUNDS[0], status="active", intacct_entity="67000")
        self.add(M.IrFund, name=R.SAMPLE_FUNDS[1], status="active")
        self.add(M.IrInvestor, display_name="Prospect")
        self.add(M.IrInvestor, display_name="Member", intacct_accounts="31010")
        d = self.read()
        self.assertEqual((d["sampleFunds"], d["canManageSample"], d["investorCount"]), (1, True, 1))
        self.assertFalse(self.read(MANAGER)["canManageSample"])

    def test_live_totals(self):
        for code, name in (("100", "Parent"), ("110", "Inside"), ("200", "Slow"), ("300", "Other")):
            self.add(M.IrFund, name=name, status="active", intacct_entity=code)

        async def fake(path, params):
            if path.endswith("/locations"):
                return {"ok": True, "entities": [{"code": c, "name": c, "parent_code": p} for c, p in (("100", None), ("110", "100"), ("200", None), ("300", None))]}
            code = params.get("location")
            if code == "200":
                raise httpx.ReadTimeout("slow")
            amount = {"100": 1000, "110": 400, "300": 50}[code]
            return {"ok": True, "rows": [{"account_no": "11101", "title": "Chase", "section": "asset", "debit": amount, "credit": 0, "bank_kind": "checking"}]}
        real, accounting._acct_get = accounting._acct_get, fake
        try:
            out = asyncio.run(B.deals_books(B._deals_ctx(B._ctx(SUPER, self.db))))
        finally:
            accounting._acct_get = real
        t = out["totals"]
        self.assertEqual((t["deals"], t["within"], t["missing"], t["cash"]), (3, 1, ["Slow"], 1050.0))


if __name__ == "__main__":
    unittest.main()
