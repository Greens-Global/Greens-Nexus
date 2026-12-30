"""A job's budget, line by line (Neil, 11/28/2026 - the development money plan).

Pins:
  * budget lines are kept by the job's managers who may see its money (the
    commitments' gate); a line is a cost code (optional), a name and an
    amount; one line per cost code on a job;
  * once a job has lines its Budget is their total plus approved changes
    (source "lines"), and the forecast, variance and Over Budget follow it;
  * each line reads Committed (commitments coded to it) and Actual (posted,
    from the books) beside it; Left and Over are worked out; cost on a code
    with no line shows under "notIn", never hidden;
  * with the books unread, every actual is None - never 0;
  * a new amount needs a reason, kept with before and after; Void takes the
    line out; nothing is deleted;
  * several lines save together or not at all.

Run: python -m pytest test_construction_budget.py -q
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)

import cache                 # noqa: E402
import construction_budget   # noqa: E402
import models                # noqa: E402
from construction_jobs_testkit import CREW, MGR_A, MGR_B, JobsBase  # noqa: E402
from routers import accounting, accounting_partners  # noqa: E402

GROUP = "grp-budget-acct"
# /reports/buckets?by=item on the job's Project-Job: 30,000 sitework, 12,000 concrete, 500 with no code.
ITEM_ROWS = [
    {"account_no": "17100", "title": "Construction in Progress", "section": "asset", "bucket": "02-100", "debit": 30000, "credit": 0},
    {"account_no": "17100", "title": "Construction in Progress", "section": "asset", "bucket": "03-300", "debit": 12000, "credit": 0},
    {"account_no": "61000", "title": "Permits", "section": "expense", "bucket": "", "debit": 500, "credit": 0},
    {"account_no": "20000", "title": "Accounts Payable", "section": "liability", "bucket": "02-100", "debit": 0, "credit": 30000},
]
LABELS = {"02-100": "Sitework", "03-300": "Concrete"}


async def fake_vendors(params):
    return [{"id": "V-100", "name": "Acme Grading", "status": "active"}]


class BudgetTests(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.NexusGroup, models.NexusGroupMember, models.NexusAccessScope, models.ConstructionCommitment,
                  models.ConstructionBudgetLine, models.ConstructionChangeOrder, models.Requisition, models.ExpenseReimbursement):
            self.db.query(m).delete(synchronize_session=False)
        self.db.add(models.NexusGroup(id=GROUP, name="Budget Test Accounting", allowed_modules="accounting:viewer"))
        for em in (MGR_A, MGR_B):
            self.db.add(models.NexusGroupMember(group_id=GROUP, email=em))
        job = self.db.get(models.ConstructionProject, "pa")
        job.contract_value = 60000.0
        job.intacct_project_id = "PJ-104"
        job.intacct_entity = "15000"
        job.manager_emails = [MGR_A]
        self.db.commit()
        cache.module_grants.invalidate()
        self.books = True

        async def fake_get(path, params):
            clean = {k: v for k, v in params.items() if v is not None}
            if path.endswith("/reports/locations"):
                return {"ok": True, "entities": [{"code": "15000", "name": "Greens Escondido, LLC.", "parent_code": None}]}
            if path.endswith("/api/internal/accounts"):
                raise accounting.UpstreamError(404, "no chart")
            if path.endswith("/reports/buckets"):
                if not self.books:
                    raise accounting.UpstreamError(502, "The books did not answer.")
                if clean.get("by") == "vendor":
                    return {"ok": True, "rows": [], "labels": {}}
                if clean.get("by") == "project":
                    return {"ok": True, "rows": [{**r, "bucket": "PJ-104"} for r in ITEM_ROWS], "labels": {}}
                return {"ok": True, "rows": ITEM_ROWS, "labels": LABELS}
            raise AssertionError(f"unexpected accounting call {path}")

        self._real_get, accounting._acct_get = accounting._acct_get, fake_get
        self._real_vendors, accounting_partners._get = accounting_partners._get, fake_vendors

    def tearDown(self):
        accounting._acct_get = self._real_get
        accounting_partners._get = self._real_vendors
        super().tearDown()

    def add(self, code="02-100", label="Sitework", amount=40000, **kw):
        return self.client.post("/construction/projects/pa/budget-lines", json={"cost_code": code, "label": label, "amount": amount, **kw})

    def money(self):
        return self.client.get("/construction/projects/pa/money").json()

    def test_only_job_managers_with_money_keep_the_budget(self):
        self.as_(CREW)
        self.assertEqual(self.add().status_code, 403)
        self.as_(MGR_B)
        self.assertEqual(self.add().status_code, 404)          # another company's job
        self.as_(MGR_A)
        for bad in ({"code": "", "label": " "}, {"code": "not a code!"}, {"amount": -1}, {"amount": "lots"}):
            self.assertEqual(self.add(**bad).status_code, 422, bad)
        r = self.add()
        self.assertEqual(r.status_code, 201, r.text)
        # One line per cost code; a line with no code may repeat.
        r = self.add(amount=1)
        self.assertEqual((r.status_code, r.json()["detail"]), (422, "Cost code 02-100 already has a budget line."))
        self.assertEqual(self.add(code="", label="Contingency", amount=5000).status_code, 201)
        self.assertEqual(self.add(code="", label="Financing", amount=7000).status_code, 201)
        # A line with a code and no name is named by its code.
        self.add(code="09-900", label="", amount=10)
        self.assertEqual(self.db.query(models.ConstructionBudgetLine).filter_by(cost_code="09-900").one().label, "09-900")

    def test_the_budget_is_the_lines_and_each_reads_committed_and_actual(self):
        self.as_(MGR_A)
        before = self.money()
        self.assertEqual((before["budget"]["source"], before["budget"]["amount"]), ("contract", 60000.0))
        self.assertEqual(before["budgetLines"]["rows"], [])
        self.add()                                              # Sitework 40,000: actual 30,000
        self.add(code="03-300", label="Concrete", amount=10000)  # Concrete 10,000: actual 12,000 - over
        self.add(code="", label="Contingency", amount=5000)
        self.client.post("/construction/projects/pa/commitments", json={"vendor_id": "V-100", "amount": 45000, "cost_code": "02-100", "title": "Grading"})
        self.client.post("/construction/projects/pa/commitments", json={"vendor_id": "V-100", "amount": 2000, "cost_code": "16-000", "title": "Temp power"})
        body = self.money()
        self.assertEqual(body["budget"], {"amount": 55000.0, "contractValue": 60000.0, "approvedChanges": 0.0, "source": "lines", "linesTotal": 55000.0})
        bl = body["budgetLines"]
        rows = {r["label"]: r for r in bl["rows"]}
        self.assertEqual([r["label"] for r in bl["rows"]], ["Sitework", "Concrete", "Contingency"])   # the order kept
        site = rows["Sitework"]
        self.assertEqual((site["amount"], site["originalAmount"], site["committed"], site["actual"], site["left"], site["over"]),
                         (40000.0, 40000.0, 45000.0, 30000.0, 10000.0, 5000.0))      # committed runs 5,000 past the line
        self.assertEqual(([a["account_no"] for a in site["accounts"]], site["key"]), (["17100"], "02-100"))   # the drill
        self.assertEqual((rows["Concrete"]["actual"], rows["Concrete"]["left"], rows["Concrete"]["over"]), (12000.0, -2000.0, 2000.0))
        self.assertEqual((rows["Contingency"]["actual"], rows["Contingency"]["committed"], rows["Contingency"]["over"]), (0.0, 0.0, 0.0))
        # Cost and commitments on a code with no line are shown, never hidden.
        self.assertEqual([(r["code"], r["label"], r["actual"], r["committed"]) for r in bl["notIn"]],
                         [("16-000", "16-000", 0.0, 2000.0), ("", "No Cost Code", 500.0, 0.0)])
        # 12/29/2026: `budget` is the lines with the approved changes they carry (none here).
        self.assertEqual(bl["totals"], {"original": 55000.0, "amount": 55000.0, "changes": 0.0, "budget": 55000.0, "committed": 45000.0,
                                        "actual": 42000.0, "left": 13000.0, "notInActual": 500.0, "notInCommitted": 2000.0})
        # The forecast follows the lines: max(55,000 + 0, 42,500 actual + 47,000 open).
        self.assertEqual((body["actual"]["amount"], body["forecast"], body["overBudget"]), (42500.0, 89500.0, True))

    def test_approved_changes_sit_on_top_of_the_lines(self):
        CO = models.ConstructionChangeOrder
        self.db.add(CO(id="co-b1", project_id="pa", number="CO-001", title="Extra drain", status="signed", amount=3000, deleted_at="",
                       applied_at="2026-11-20T00:00:00"))
        self.db.commit()
        self.as_(MGR_A)
        self.add(amount=50000)
        b = self.money()["budget"]
        self.assertEqual((b["source"], b["linesTotal"], b["approvedChanges"], b["amount"]), ("lines", 50000.0, 3000.0, 53000.0))

    def test_with_the_books_unread_every_actual_is_unknown(self):
        self.as_(MGR_A)
        self.add()
        self.books = False
        body = self.money()
        self.assertTrue(body["booksError"])
        row = body["budgetLines"]["rows"][0]
        self.assertEqual((row["actual"], row["left"]), (None, None))
        self.assertEqual((body["budgetLines"]["totals"]["actual"], body["budgetLines"]["totals"]["left"]), (None, None))
        self.assertEqual(body["budget"]["amount"], 40000.0)      # the budget is Nexus's own, so it still reads

    def test_a_new_amount_needs_a_reason_and_void_takes_the_line_out(self):
        self.as_(MGR_A)
        lid = self.add().json()["id"]
        edit = lambda **b: self.client.patch(f"/construction/budget-lines/{lid}", json=b)   # noqa: E731
        r = edit(amount=46000)
        self.assertEqual((r.status_code, r.json()["detail"]), (422, "Say why the budget changed."))
        self.assertEqual(edit(amount=46000, reason="Rock found at the north pad").status_code, 200)
        self.assertEqual(edit(label="Sitework and Grading", notes="See the geotech report").status_code, 200)   # no reason needed
        self.assertEqual(edit(amount=46000).status_code, 200)                                                    # the same amount: nothing to explain
        row = self.fresh(models.ConstructionBudgetLine, lid)
        self.assertEqual((row.amount, row.original_amount, row.label, row.notes), (46000.0, 40000.0, "Sitework and Grading", "See the geotech report"))
        act = self.db.query(models.ConstructionActivity).filter_by(entity_id=lid, type="budget_line_changed").one()
        self.assertEqual((act.before, act.after, act.actor_email), ({"amount": 40000.0}, {"amount": 46000.0, "reason": "Rock found at the north pad"}, MGR_A))
        line = self.money()["budgetLines"]["rows"][0]
        self.assertEqual((line["originalAmount"], line["amount"]), (40000.0, 46000.0))
        # Moving it onto a code another line holds is refused.
        self.add(code="03-300", label="Concrete", amount=1)
        self.assertEqual(edit(cost_code="03-300").status_code, 422)
        self.assertEqual(edit(status="gone").status_code, 422)
        # Void: out of the budget, kept as a row, and its code is free again.
        self.assertEqual(edit(status="void").status_code, 200)
        self.assertEqual(self.fresh(models.ConstructionBudgetLine, lid).status, "void")
        self.assertEqual([r["label"] for r in self.money()["budgetLines"]["rows"]], ["Concrete"])
        self.assertEqual(edit(amount=1, reason="again").status_code, 409)
        self.assertEqual(self.add().status_code, 201)
        self.as_(CREW)
        self.assertEqual(edit(label="x").status_code, 403)
        self.assertEqual(self.client.patch("/construction/budget-lines/nope", json={"label": "x"}).status_code, 404)

    def test_several_lines_save_together_or_not_at_all(self):
        self.as_(MGR_A)
        bulk = lambda lines: self.client.post("/construction/projects/pa/budget-lines/bulk", json={"lines": lines})   # noqa: E731
        good = [{"cost_code": "02-100", "label": "Sitework", "amount": 40000}, {"cost_code": "03-300", "label": "Concrete", "amount": 10000},
                {"cost_code": "", "label": "Contingency", "amount": 5000}]
        self.assertEqual(bulk([]).status_code, 422)
        r = bulk([*good, {"cost_code": "02-100", "label": "Again", "amount": 1}])
        self.assertEqual((r.status_code, r.json()["detail"]), (422, "Line 4: cost code 02-100 is in the list twice."))
        r = bulk([good[0], {"cost_code": "", "label": "", "amount": 1}])
        self.assertEqual((r.status_code, r.json()["detail"]), (422, "Line 2: A budget line needs a name or a cost code."))
        self.assertEqual(self.db.query(models.ConstructionBudgetLine).count(), 0)          # nothing kept from a refused list
        r = bulk(good)
        self.assertEqual((r.status_code, len(r.json()["ids"])), (201, 3))
        self.assertEqual(construction_budget.total(construction_budget.job_lines(self.db, "pa")), 55000.0)
        # A code already on the job refuses the whole list.
        self.assertEqual(bulk([{"cost_code": "09-900", "label": "Paint", "amount": 1}, {"cost_code": "03-300", "label": "More", "amount": 1}]).status_code, 422)
        self.assertEqual(self.db.query(models.ConstructionBudgetLine).count(), 3)
        self.as_(CREW)
        self.assertEqual(bulk(good).status_code, 403)

    def test_the_dashboard_flag_follows_the_lines(self):
        """A job with budget lines and no contract value has a budget to be over."""
        job = self.db.get(models.ConstructionProject, "pa")
        job.contract_value = 0.0
        self.db.commit()
        self.as_(MGR_A)
        self.assertEqual(self.client.get("/construction/money/flags").json()["flags"], {})
        self.add(amount=40000)                                  # actual 42,500 on the job
        flags = self.client.get("/construction/money/flags").json()["flags"]
        self.assertEqual((flags["pa"]["budget"], flags["pa"]["overBudget"]), (40000.0, True))
        self.assertEqual(construction_budget.totals_by_job(self.db, ["pa", "pb", ""]), {"pa": 40000.0})
