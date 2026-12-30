"""Construction money, the 12/29/2026 build (Neil: "do it all as one build").

Pins:
  * WHO: what Nexus keeps - budget lines, commitments, labor codes - is the
    job's managers' with no tier floor and no Accounting grant; what is read
    from the books needs the grant and the entity, and without it the answer
    says `books: {allowed: false, reason}` with every such figure null;
  * `overBy` is the server's own overrun (open commitments in it), never
    negative; a pending change alone is no variance;
  * ONE budget: an approved change order is carried on the budget line of
    its cost code, else on the line "Approved Changes" - Money and Draws
    read the same total, and the change's money can be drawn;
  * cost with no cost code in the books is said in words, never a silent $0;
  * a draw funded for less than it asked carries the difference into the
    next draw; a draw is not voided, nor its funding taken off, under a
    later draw that stands on it;
  * a second job is not mapped to a Project-Job another live job holds;
  * a vendor that billed past its lien waivers is flagged for the gap.

Run: python -m pytest test_construction_r3_c_money.py -q -p no:cacheprovider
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
import construction_draws    # noqa: E402
import construction_money    # noqa: E402
import models                # noqa: E402
from construction_jobs_testkit import A, CREW, MGR_A, MGR_A2, MGR_B, JobsBase  # noqa: E402
from routers import accounting, accounting_partners  # noqa: E402

GROUP = "grp-r3c-acct"
LABELS = {"02-100": "Sitework", "03-300": "Concrete"}
CO = models.ConstructionChangeOrder


def item_rows(site, concrete, coded=True):
    return [
        {"account_no": "17100", "title": "Construction in Progress", "section": "asset", "bucket": "02-100" if coded else "", "debit": site, "credit": 0},
        {"account_no": "17100", "title": "Construction in Progress", "section": "asset", "bucket": "03-300" if coded else "", "debit": concrete, "credit": 0},
    ]


async def fake_vendors(params):
    return [{"id": "V-100", "name": "Acme Grading", "status": "active"}]


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.NexusGroup, models.NexusGroupMember, models.NexusAccessScope, models.ConstructionCommitment,
                  models.ConstructionBudgetLine, models.ConstructionDraw, CO):
            self.db.query(m).delete(synchronize_session=False)
        self.db.add(models.NexusGroup(id=GROUP, name="R3C Accounting", allowed_modules="accounting:viewer"))
        self.db.add(models.NexusGroupMember(group_id=GROUP, email=MGR_A))     # MGR_A2 and CREW hold no Accounting grant
        job = self.db.get(models.ConstructionProject, "pa")
        job.contract_value = 0.0
        job.intacct_project_id = "PJ-104"
        job.intacct_entity = "15000"
        job.manager_emails = [MGR_A, MGR_A2]
        self.db.commit()
        cache.module_grants.invalidate()
        self.posted = {"early": (30000, 12000), "late": (52000, 12000)}
        self.cut = "2026-10-31"
        self.coded = True
        self.billed = 30000
        self.calls = []

        async def fake_get(path, params):
            clean = {k: v for k, v in params.items() if v is not None}
            self.calls.append((path.rsplit("/", 1)[-1], clean.get("by")))
            if path.endswith("/reports/locations"):
                return {"ok": True, "entities": [{"code": "15000", "name": "Greens Escondido, LLC.", "parent_code": None}]}
            if path.endswith("/api/internal/accounts"):
                raise accounting.UpstreamError(404, "no chart")
            if path.endswith("/reports/dimensions"):
                return {"values": [{"code": "PJ-104", "name": "Escondido"}, {"code": "02-100", "name": "Sitework"}]}
            if path.endswith("/reports/buckets"):
                if clean.get("by") == "vendor":
                    return {"ok": True, "rows": [{"account_no": "17100", "title": "Construction in Progress", "section": "asset",
                                                  "bucket": "V-100", "debit": self.billed, "credit": 0}], "labels": {}}
                site, conc = self.posted["early" if (clean.get("to") or "") <= self.cut else "late"]
                if clean.get("by") == "project":
                    return {"ok": True, "rows": [{"account_no": "17100", "title": "CIP", "section": "asset", "bucket": "PJ-104",
                                                  "debit": site + conc, "credit": 0}], "labels": {"PJ-104": "Escondido"}}
                return {"ok": True, "rows": item_rows(site, conc, self.coded), "labels": LABELS}
            raise AssertionError(f"unexpected accounting call {path}")

        self._real_get, accounting._acct_get = accounting._acct_get, fake_get
        self._real_vendors, accounting_partners._get = accounting_partners._get, fake_vendors
        self.as_(MGR_A)

    def tearDown(self):
        accounting._acct_get = self._real_get
        accounting_partners._get = self._real_vendors
        super().tearDown()

    def line(self, code, label, amount):
        r = self.client.post("/construction/projects/pa/budget-lines", json={"cost_code": code, "label": label, "amount": amount})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["id"]

    def money(self):
        return self.client.get("/construction/projects/pa/money").json()

    def start(self, through="2026-10-31"):
        return self.client.post("/construction/projects/pa/draws", json={"through_on": through})

    def draw(self, did):
        return self.client.get(f"/construction/draws/{did}").json()

    def act(self, did, action, **kw):
        return self.client.post(f"/construction/draws/{did}/status", json={"action": action, **kw})

    def change(self, cid, amount, status="signed", **kw):
        self.db.add(CO(id=cid, project_id="pa", number=f"CO-{cid}", title=f"Change {cid}", amount=amount, status=status,
                       deleted_at="", applied_at="", **kw))
        self.db.commit()


class WhoKeepsWhat(Base):
    def test_a_job_manager_keeps_the_budget_without_accounting_access(self):
        self.as_(MGR_A2)                                    # a manager of the job, no Accounting grant
        lid = self.line("02-100", "Sitework", 60000)
        r = self.client.post("/construction/projects/pa/commitments", json={"vendor_id": "V-100", "amount": 40000, "cost_code": "02-100"})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(self.client.patch(f"/construction/budget-lines/{lid}", json={"amount": 65000, "reason": "Rock"}).status_code, 200)
        r = self.client.put("/construction/projects/pa/labor-codes", json={"codes": [{"code": "02-100", "name": "Sitework"}]})
        self.assertEqual(r.status_code, 200, r.text)
        self.calls.clear()
        m = self.money()
        self.assertTrue(m["allowed"])
        self.assertEqual(m["books"], {"allowed": False, "reason": "Actual cost needs Accounting access."})
        self.assertEqual((m["budget"]["amount"], m["commitments"]["total"], m["canEdit"], m["canMap"]), (65000.0, 40000.0, True, False))
        # Nothing from the books: not a figure, not a call.
        self.assertEqual((m["actual"], m["client"], m["forecast"], m["variance"], m["overBy"], m["commitments"]["rows"][0]["billed"]),
                         (None, None, None, None, None, None))
        self.assertEqual(self.calls, [])
        self.assertEqual(self.client.get("/construction/money/flags").json(), {"flags": {}})
        # Mapping reads the books, so it still needs the grant.
        r = self.client.put("/construction/projects/pa/books", json={"intacctProjectId": "PJ-104", "intacctEntity": "15000"})
        self.assertEqual((r.status_code, r.json()["detail"]), (403, "Money needs Accounting access."))

    def test_a_job_manager_by_list_needs_no_tier(self):
        job = self.db.get(models.ConstructionProject, "pa")
        job.manager_emails = [MGR_A, CREW]                  # an Employee-tier superintendent named a manager
        self.db.commit()
        self.as_(CREW)
        self.assertTrue(self.money()["allowed"])
        self.assertEqual(self.client.post("/construction/projects/pa/budget-lines", json={"label": "Land", "amount": 1}).status_code, 201)

    def test_crew_and_other_companies_see_nothing(self):
        self.as_(CREW)
        self.assertEqual(self.money(), {"allowed": False, "reason": "You do not have access to this job's money."})
        self.assertEqual(self.client.post("/construction/projects/pa/budget-lines", json={"label": "Land", "amount": 1}).status_code, 403)
        self.assertEqual(self.client.get("/construction/projects/pa/draws").json()["allowed"], False)
        self.as_(MGR_B)
        self.assertEqual(self.client.get("/construction/projects/pa/money").status_code, 404)

    def test_cost_codes_without_accounting_access_are_names_only(self):
        self.as_(MGR_A2)
        self.line("09-900", "Painting", 500)
        got = self.client.get("/construction/projects/pa/cost-codes").json()
        self.assertTrue(got["limited"])
        codes = {c["code"]: c for c in got["codes"]}
        self.assertEqual(set(codes), {"02-100", "03-300", "09-900"})       # the job's entity's codes, and the ones it already uses
        self.assertEqual(set(codes["02-100"]), {"code", "name", "onJob", "kind"})
        self.as_(CREW)
        self.assertEqual(self.client.get("/construction/projects/pa/cost-codes").status_code, 403)


class Figures(Base):
    def test_over_by_is_the_servers_and_counts_open_commitments(self):
        self.line("02-100", "Sitework", 100000)
        self.client.post("/construction/projects/pa/commitments", json={"vendor_id": "V-100", "amount": 100000, "cost_code": "02-100"})
        m = self.money()
        # actual 64,000 + open commitments 70,000 (100,000 less 30,000 billed) against 100,000
        self.assertEqual((m["actual"]["amount"], m["commitments"]["open"], m["overBudget"], m["overBy"], m["forecast"], m["variance"]),
                         (64000.0, 70000.0, True, 34000.0, 134000.0, -34000.0))
        self.assertEqual(self.client.get("/construction/money/flags").json()["flags"]["pa"]["overBy"], 34000.0)

    def test_a_pending_change_alone_is_no_variance(self):
        self.line("02-100", "Sitework", 100000)
        self.change("p1", 7000, status="sent")
        m = self.money()
        self.assertEqual((m["changes"]["pending"], m["forecast"], m["variance"], m["overBy"], m["overBudget"]),
                         (7000.0, 107000.0, 0.0, 0.0, False))
        self.assertEqual(construction_money.worked_out(actual=None, budget=1, committed=0, pending=0)["overBy"], None)

    def test_one_budget_for_money_and_draws(self):
        self.line("02-100", "Sitework", 30000)
        self.line("03-300", "Concrete", 12000)
        self.change("a", 10000, cost_code="02-100")          # carried on Sitework
        self.change("b", 2500)                                # no code: the "Approved Changes" line
        self.change("c", 900, cost_code="77-777")             # a code the job has no line for: the same line
        self.change("d", 5000, status="draft")
        m = self.money()
        rows = {r["label"]: r for r in m["budgetLines"]["rows"]}
        self.assertEqual([r["label"] for r in m["budgetLines"]["rows"]], ["Sitework", "Concrete", "Approved Changes"])
        self.assertEqual((rows["Sitework"]["amount"], rows["Sitework"]["changes"], rows["Sitework"]["budget"]), (30000.0, 10000.0, 40000.0))
        self.assertEqual((rows["Approved Changes"]["id"], rows["Approved Changes"]["carried"], rows["Approved Changes"]["budget"]),
                         (construction_budget.CHANGES_LINE, True, 3400.0))
        t = m["budgetLines"]["totals"]
        self.assertEqual((t["amount"], t["changes"], t["budget"], m["budget"]["amount"]), (42000.0, 13400.0, 55400.0, 55400.0))
        lst = self.client.get("/construction/projects/pa/draws").json()
        self.assertEqual((lst["budget"], lst["left"]), (55400.0, 55400.0))      # the same figure
        # The change's cost posted (sitework 52,000): drawn on its line, measured against the line WITH its change (40,000).
        self.cut = "2000-01-01"
        did = self.start().json()["id"]
        d = self.draw(did)
        by = {r["label"]: r for r in d["rows"]}
        self.assertEqual((by["Sitework"]["budget"], by["Sitework"]["amount"], by["Sitework"]["over"]), (40000.0, 52000.0, 12000.0))
        self.assertEqual((by["Approved Changes"]["lineId"], by["Approved Changes"]["carried"], by["Approved Changes"]["amount"]),
                         (construction_budget.CHANGES_LINE, True, 0.0))
        # The uncoded change's money is typed on its own line and is inside its budget.
        r = self.client.patch(f"/construction/draws/{did}", json={"lines": [{"lineId": construction_budget.CHANGES_LINE, "amount": 3400}]})
        self.assertEqual(r.status_code, 200, r.text)
        d = self.draw(did)
        self.assertEqual(({r["label"]: r for r in d["rows"]}["Approved Changes"]["over"], d["totals"]["budget"]), (0.0, 55400.0))
        # The stored line is never the carried one.
        self.assertEqual(self.client.patch(f"/construction/budget-lines/{construction_budget.CHANGES_LINE}", json={"amount": 1, "reason": "x y z"}).status_code, 404)

    def test_cost_with_no_cost_code_is_said_in_words(self):
        self.coded = False
        self.line("02-100", "Sitework", 60000)
        m = self.money()
        self.assertEqual((m["actual"]["by"], m["budgetLines"]["rows"][0]["actual"]), ("account", 0.0))
        self.assertEqual(m["budgetLines"]["note"], construction_budget.UNCODED)
        self.assertIn({"key": "codes", "text": construction_budget.UNCODED}, m["setup"])
        r = self.start().json()
        self.assertEqual((r["amount"], r["booksRead"], r["note"]), (0.0, True, construction_budget.UNCODED))
        # The job's GL accounts are offered as codes; a line keyed to one reads its cost.
        codes = self.client.get("/construction/projects/pa/cost-codes").json()["codes"]
        self.assertIn({"code": "17100", "name": "Construction in Progress", "onJob": True, "kind": "account"}, codes)
        self.line("17100", "All Hard Cost", 80000)
        m = self.money()
        self.assertEqual((m["budgetLines"]["note"], {r["label"]: r["actual"] for r in m["budgetLines"]["rows"]}["All Hard Cost"]), ("", 64000.0))

    def test_what_is_left_to_set_up(self):
        job = self.db.get(models.ConstructionProject, "pa")
        job.intacct_project_id = ""
        self.db.commit()
        self.assertEqual([s["key"] for s in self.money()["setup"]], ["budget", "books", "commitments"])

    def test_a_vendor_that_billed_past_its_waivers_is_flagged(self):
        self.line("02-100", "Sitework", 60000)
        cid = self.client.post("/construction/projects/pa/commitments", json={"vendor_id": "V-100", "amount": 45000}).json()["id"]
        row = self.money()["commitments"]["rows"][0]
        self.assertEqual((row["waiverMissing"], row["waiverGap"]), (True, 30000.0))
        w = {"kind": "conditional_progress", "through_on": "2026-09-30", "amount": 10000}
        self.assertEqual(self.client.post(f"/construction/commitments/{cid}/waivers", json=w).status_code, 201)
        row = self.money()["commitments"]["rows"][0]
        self.assertEqual((row["waiverMissing"], row["waiverGap"]), (False, 20000.0))       # 30,000 billed, 10,000 waived
        did = self.start().json()["id"]
        self.assertEqual(self.draw(did)["waiversMissing"],
                         [{"vendorId": "V-100", "vendorName": "Acme Grading", "billed": 30000.0, "none": False, "gap": 20000.0}])
        self.client.post(f"/construction/commitments/{cid}/waivers", json={"kind": "unconditional_final", "through_on": "2026-10-31"})
        self.assertEqual((self.money()["commitments"]["rows"][0]["waiverGap"], self.draw(did)["waiversMissing"]), (0.0, []))

    def test_a_second_job_is_not_mapped_to_a_code_another_holds(self):
        self.db.add(self.job("pa2", "Job A2", A, managers=[MGR_A]))
        self.db.add(self.job("pa3", "Job A3", A, managers=[MGR_A], archived=True, intacct_project_id="PJ-900", intacct_entity="15000"))
        self.db.commit()
        r = self.client.put("/construction/projects/pa2/books", json={"intacctProjectId": "PJ-104", "intacctEntity": "15000"})
        self.assertEqual(r.status_code, 409)
        self.assertIn("is already mapped to the job Job A", r.json()["detail"])
        self.assertEqual(self.fresh(models.ConstructionProject, "pa2").intacct_project_id or "", "")
        # Saving a job's own mapping again is not a clash.
        self.assertEqual(self.client.put("/construction/projects/pa/books", json={"intacctProjectId": "PJ-104", "intacctEntity": "15000"}).status_code, 200)


class Draws(Base):
    def setUp(self):
        super().setUp()
        self.site = self.line("02-100", "Sitework", 60000)
        self.conc = self.line("03-300", "Concrete", 20000)

    def test_a_draw_funded_short_carries_the_difference(self):
        one = self.start().json()["id"]
        self.assertEqual(self.draw(one)["amount"], 42000.0)
        self.act(one, "submit")
        r = self.act(one, "fund", funded_on="2026-11-05", funded_amount=32000)
        self.assertEqual((r.status_code, r.json()["shortfall"]), (200, 10000.0))
        self.assertIn("$10,000.00 was not funded", r.json()["note"])
        lst = self.client.get("/construction/projects/pa/draws").json()
        self.assertEqual((lst["asked"], lst["drawn"], lst["funded"], lst["unfunded"], lst["left"]), (42000.0, 32000.0, 32000.0, 10000.0, 48000.0))
        self.assertEqual(lst["draws"][0]["shortfall"], 10000.0)
        two = self.start("2026-11-30").json()
        self.assertEqual((two["amount"], two["carriedFrom"]), (32000.0, {"number": 1, "amount": 10000.0}))   # 64,000 cost - 32,000 funded
        d = self.draw(two["id"])
        self.assertEqual((d["totals"]["previous"], d["totals"]["toDate"], d["carriedFrom"]), (32000.0, 64000.0, {"number": 1, "amount": 10000.0}))
        self.assertEqual(d["books"], {"allowed": True, "reason": ""})
        # Each line counts its share of what was funded, to the cent.
        self.assertEqual(sum(x["amount"] for x in construction_draws.counted(self.fresh(models.ConstructionDraw, one))), 32000.0)

    def test_an_earlier_draw_is_not_undone_under_a_later_one(self):
        one = self.start().json()["id"]
        self.act(one, "submit")
        two = self.start("2026-11-30").json()["id"]              # a draft, proposed as the cost less Draw 1
        r = self.act(one, "void")
        self.assertEqual(r.status_code, 409)
        self.assertEqual(r.json()["detail"], "Draw 2 came after this one and was proposed from what this one drew. Void that one first.")
        self.act(two, "submit")
        self.assertIn("counts it as drawn", self.act(one, "void").json()["detail"])
        # Funding taken off a short-funded draw would count the carried money twice.
        self.act(two, "void")
        self.act(one, "fund", funded_on="2026-11-05", funded_amount=40000)
        three = self.start("2026-11-30").json()["id"]
        self.act(three, "submit")
        r = self.act(one, "unfund")
        self.assertEqual((r.status_code, r.json()["detail"]), (409, "Draw 3 carries what this one was not funded. Void that one first."))

    def test_a_manager_without_the_books_starts_a_draw_with_nothing_proposed(self):
        self.as_(MGR_A2)
        self.calls.clear()
        r = self.start()
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual((r.json()["amount"], r.json()["booksRead"], r.json()["books"]),
                         (0.0, False, {"allowed": False, "reason": "Actual cost needs Accounting access."}))
        did = r.json()["id"]
        d = self.draw(did)
        # One draw's `books` is Money's own shape, so the screen says the reason where the posted cost would be.
        self.assertEqual((d["books"], d["rows"][0]["actual"], d["waiversMissing"]),
                         ({"allowed": False, "reason": "Actual cost needs Accounting access."}, None, []))
        self.assertEqual(d["books"], self.money()["books"])
        self.assertEqual(self.calls, [])
        r = self.client.post(f"/construction/draws/{did}/propose")
        self.assertEqual((r.status_code, r.json()["detail"]), (403, "Actual cost needs Accounting access."))
        # What is asked is typed, and the draw is submitted.
        self.client.patch(f"/construction/draws/{did}", json={"lines": [{"lineId": self.site, "amount": 5000}]})
        self.assertEqual(self.act(did, "submit").status_code, 200)


if __name__ == "__main__":
    import unittest
    unittest.main()
