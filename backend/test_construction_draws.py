"""Draws on a job's budget (Neil, 11/28/2026 - the development money plan).

Pins:
  * a draw needs budget lines and is started by the job's managers who may
    see its money; its lines are PROPOSED from the books - each coded line's
    posted cost through the draw's day less what earlier draws drew on it,
    never below zero; nothing is proposed when the books cannot be read;
  * one draft at a time; a draw counts as drawn once submitted or funded;
  * Previous, Drawn to Date, Left to Draw and Over are worked out;
  * a draft's lines can be changed; a submitted draw is reopened to change;
  * funded keeps the lender's day and amount; a funded draw is not voided;
  * a later draw that counts on an earlier one keeps it from being undone;
  * vendors that billed with no lien waiver are listed on the draw.

Run: python -m pytest test_construction_draws.py -q
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)

import cache                 # noqa: E402
import construction_draws    # noqa: E402
import models                # noqa: E402
from construction_jobs_testkit import CREW, MGR_A, MGR_B, JobsBase  # noqa: E402
from routers import accounting, accounting_partners  # noqa: E402

GROUP = "grp-draw-acct"
LABELS = {"02-100": "Sitework", "03-300": "Concrete"}


def item_rows(site, concrete):
    return [
        {"account_no": "17100", "title": "Construction in Progress", "section": "asset", "bucket": "02-100", "debit": site, "credit": 0},
        {"account_no": "17100", "title": "Construction in Progress", "section": "asset", "bucket": "03-300", "debit": concrete, "credit": 0},
        {"account_no": "61000", "title": "Permits", "section": "expense", "bucket": "", "debit": 500, "credit": 0},
    ]


async def fake_vendors(params):
    return [{"id": "V-100", "name": "Acme Grading", "status": "active"}]


class DrawTests(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.NexusGroup, models.NexusGroupMember, models.NexusAccessScope, models.ConstructionCommitment,
                  models.ConstructionBudgetLine, models.ConstructionDraw, models.ConstructionChangeOrder):
            self.db.query(m).delete(synchronize_session=False)
        self.db.add(models.NexusGroup(id=GROUP, name="Draw Test Accounting", allowed_modules="accounting:viewer"))
        for em in (MGR_A, MGR_B):
            self.db.add(models.NexusGroupMember(group_id=GROUP, email=em))
        job = self.db.get(models.ConstructionProject, "pa")
        job.contract_value = 0.0
        job.intacct_project_id = "PJ-104"
        job.intacct_entity = "15000"
        job.manager_emails = [MGR_A]
        self.db.commit()
        cache.module_grants.invalidate()
        self.books = True
        # Posted cost by the day asked for: more has posted by the later day.
        self.posted = {"early": (30000, 12000), "late": (52000, 12000)}
        self.cut = "2026-10-31"
        self.asked = []

        async def fake_get(path, params):
            clean = {k: v for k, v in params.items() if v is not None}
            if path.endswith("/reports/locations"):
                return {"ok": True, "entities": [{"code": "15000", "name": "Greens Escondido, LLC.", "parent_code": None}]}
            if path.endswith("/api/internal/accounts"):
                raise accounting.UpstreamError(404, "no chart")
            if path.endswith("/reports/buckets"):
                if not self.books:
                    raise accounting.UpstreamError(502, "The books did not answer.")
                self.asked.append((clean.get("by"), clean.get("to")))
                if clean.get("by") == "vendor":
                    return {"ok": True, "rows": [{"account_no": "17100", "title": "Construction in Progress", "section": "asset",
                                                  "bucket": "V-100", "debit": 30000, "credit": 0}], "labels": {}}
                site, conc = self.posted["early" if (clean.get("to") or "") <= self.cut else "late"]
                return {"ok": True, "rows": item_rows(site, conc), "labels": LABELS}
            raise AssertionError(f"unexpected accounting call {path}")

        self._real_get, accounting._acct_get = accounting._acct_get, fake_get
        self._real_vendors, accounting_partners._get = accounting_partners._get, fake_vendors

    def tearDown(self):
        accounting._acct_get = self._real_get
        accounting_partners._get = self._real_vendors
        super().tearDown()

    # helpers
    def line(self, code, label, amount):
        return self.client.post("/construction/projects/pa/budget-lines", json={"cost_code": code, "label": label, "amount": amount}).json()["id"]

    def budget(self):
        return {"site": self.line("02-100", "Sitework", 50000), "conc": self.line("03-300", "Concrete", 20000),
                "cont": self.line("", "Contingency", 5000)}

    def start(self, through="2026-10-31", **kw):
        return self.client.post("/construction/projects/pa/draws", json={"through_on": through, **kw})

    def get(self, did):
        return self.client.get(f"/construction/draws/{did}").json()

    def act(self, did, action, **kw):
        return self.client.post(f"/construction/draws/{did}/status", json={"action": action, **kw})

    def listing(self):
        return self.client.get("/construction/projects/pa/draws").json()

    def test_a_draw_is_proposed_from_the_books_against_the_budget_lines(self):
        self.as_(CREW)
        self.assertEqual(self.start().status_code, 403)
        self.as_(MGR_B)
        self.assertEqual(self.start().status_code, 404)
        self.as_(MGR_A)
        r = self.start()
        self.assertEqual((r.status_code, r.json()["detail"]), (422, "Add the job's budget lines first - a draw is drawn against them."))
        ids = self.budget()
        for bad in ("10/31/2026", "", "2999-01-01"):
            self.assertEqual(self.start(through=bad).status_code, 422, bad)
        r = self.start(lender="F&M Bank")
        self.assertEqual((r.status_code, r.json()["number"], r.json()["booksRead"]), (201, 1, True))
        self.assertIn(("item", "2026-10-31"), self.asked)                    # the books were read THROUGH the draw's day
        d = self.get(r.json()["id"])
        self.assertEqual((d["number"], d["status"], d["throughOn"], d["lender"], d["amount"]), (1, "draft", "2026-10-31", "F&M Bank", 42000.0))
        rows = {x["label"]: x for x in d["rows"]}
        self.assertEqual([x["label"] for x in d["rows"]], ["Sitework", "Concrete", "Contingency"])
        self.assertEqual({k: rows["Sitework"][k] for k in ("lineId", "budget", "previous", "amount", "toDate", "left", "over", "actual")},
                         {"lineId": ids["site"], "budget": 50000.0, "previous": 0.0, "amount": 30000.0, "toDate": 30000.0, "left": 20000.0, "over": 0.0, "actual": 30000.0})
        self.assertEqual((rows["Contingency"]["amount"], rows["Contingency"]["actual"]), (0.0, None))    # no cost code: nothing to read
        self.assertEqual(d["totals"], {"budget": 75000.0, "previous": 0.0, "amount": 42000.0, "toDate": 42000.0, "left": 33000.0, "over": 0})
        # One draft at a time.
        r = self.start()
        self.assertEqual((r.status_code, r.json()["detail"]), (409, "Finish or void Draw 1 first."))
        # The list: a draft has drawn nothing yet.
        got = self.listing()
        self.assertEqual((got["allowed"], got["hasBudget"], got["hasDraft"], got["budget"], got["drawn"], got["funded"], got["left"]),
                         (True, True, True, 75000.0, 0.0, 0.0, 75000.0))
        self.assertEqual([(x["number"], x["status"], x["amount"]) for x in got["draws"]], [(1, "draft", 42000.0)])
        self.as_(CREW)
        self.assertEqual(self.listing(), {"allowed": False, "reason": "You do not have access to this job's money."})

    def test_the_next_draw_asks_only_for_what_was_not_drawn_before(self):
        self.as_(MGR_A)
        ids = self.budget()
        one = self.start().json()["id"]
        # The lender disallows 2,000 of sitework: the keeper changes the line, cost is never typed.
        r = self.client.patch(f"/construction/draws/{one}", json={"lines": [{"lineId": ids["site"], "amount": 28000}], "notes": "One invoice held back"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.get(one)["amount"], 40000.0)
        for bad in ([{"lineId": "nope", "amount": 1}], [{"lineId": ids["site"], "amount": -1}], [{"lineId": ids["site"], "amount": "lots"}], ["x"]):
            self.assertEqual(self.client.patch(f"/construction/draws/{one}", json={"lines": bad}).status_code, 422, bad)
        self.assertEqual(self.act(one, "fund", funded_on="2026-11-01").status_code, 409)       # not submitted yet
        self.assertEqual(self.act(one, "submit").status_code, 200)
        # Submitted: it counts as drawn, and is changed only by reopening.
        self.assertEqual(self.client.patch(f"/construction/draws/{one}", json={"lines": [{"lineId": ids["site"], "amount": 1}]}).status_code, 409)
        self.assertEqual(self.client.patch(f"/construction/draws/{one}", json={"lender": "F&M Bank"}).status_code, 200)
        self.assertEqual(self.act(one, "reopen").status_code, 200)
        self.assertEqual(self.act(one, "submit").status_code, 200)
        self.assertEqual((self.listing()["drawn"], self.listing()["left"]), (40000.0, 35000.0))
        # Draw 2 through a later day: sitework 52,000 posted - 28,000 drawn = 24,000; concrete 12,000 - 12,000 = 0.
        self.assertEqual(self.start(through="2026-10-01").status_code, 422)                    # before the draw ahead of it
        two = self.start(through="2026-11-20").json()
        self.assertEqual(two["number"], 2)
        d = self.get(two["id"])
        rows = {x["label"]: x for x in d["rows"]}
        self.assertEqual((rows["Sitework"]["previous"], rows["Sitework"]["amount"], rows["Sitework"]["toDate"], rows["Sitework"]["left"], rows["Sitework"]["over"]),
                         (28000.0, 24000.0, 52000.0, -2000.0, 2000.0))               # drawn past the line: said, never blocked
        self.assertEqual((rows["Concrete"]["previous"], rows["Concrete"]["amount"]), (12000.0, 0.0))
        self.assertEqual((d["amount"], d["totals"]["previous"], d["totals"]["over"]), (24000.0, 40000.0, 1))
        # Draw 1 cannot be reopened or voided while draw 2 stands on it.
        self.assertEqual(self.act(one, "reopen").status_code, 409)
        self.assertEqual(self.act(two["id"], "submit").status_code, 200)
        r = self.act(one, "void")
        self.assertEqual((r.status_code, r.json()["detail"]), (409, "Draw 2 came after this one and counts it as drawn. Void that one first."))

    def test_funded_keeps_the_lenders_answer(self):
        self.as_(MGR_A)
        self.budget()
        one = self.start().json()["id"]
        self.assertEqual(self.act(one, "submit").status_code, 200)
        self.assertEqual(self.act(one, "fund").status_code, 422)                                # no day
        self.assertEqual(self.act(one, "fund", funded_on="2999-01-01").status_code, 422)
        self.assertEqual(self.act(one, "fund", funded_on="2026-11-05", funded_amount=41000).status_code, 200)
        d = self.get(one)
        self.assertEqual((d["status"], d["fundedOn"], d["fundedAmount"], d["amount"]), ("funded", "2026-11-05", 41000.0, 42000.0))
        got = self.listing()
        # Funded short (12/29/2026): the draw has drawn what was funded; the rest is still to draw.
        self.assertEqual((got["asked"], got["drawn"], got["funded"], got["unfunded"], got["left"]), (42000.0, 41000.0, 41000.0, 1000.0, 34000.0))
        r = self.act(one, "void")
        self.assertEqual((r.status_code, r.json()["detail"]), (409, "A funded draw is kept. Take the funding off first."))
        self.assertEqual(self.act(one, "unfund").status_code, 200)
        self.assertEqual((self.get(one)["status"], self.get(one)["fundedAmount"]), ("submitted", None))
        # Funded with no amount given = funded in full.
        self.act(one, "fund", funded_on="2026-11-05")
        self.assertEqual(self.get(one)["fundedAmount"], 42000.0)
        self.act(one, "unfund")
        self.assertEqual(self.act(one, "void").status_code, 200)
        got = self.listing()
        self.assertEqual((got["draws"], got["drawn"], got["hasDraft"]), ([], 0.0, False))        # a void draw leaves the list and draws nothing
        self.assertEqual(self.db.query(models.ConstructionDraw).count(), 1)                     # kept as a row
        self.assertEqual(self.start().json()["number"], 2)                                      # its number is never reused
        self.assertEqual(self.act(one, "dance").status_code, 422)                              # not something a draw does
        acts = [a.type for a in self.db.query(models.ConstructionActivity).filter_by(entity_id=one).order_by(models.ConstructionActivity.at).all()]
        self.assertEqual(acts, ["draw_started", "draw_submit", "draw_fund", "draw_unfund", "draw_fund", "draw_unfund", "draw_void"])

    def test_nothing_is_proposed_when_the_books_cannot_be_read(self):
        self.as_(MGR_A)
        ids = self.budget()
        self.books = False
        r = self.start()
        self.assertEqual((r.status_code, r.json()["booksRead"]), (201, False))
        did = r.json()["id"]
        d = self.get(did)
        self.assertEqual((d["amount"], d["booksRead"], d["rows"][0]["actual"], d["waiversMissing"]), (0.0, False, None, []))
        self.assertEqual(self.act(did, "submit").status_code, 422)                              # nothing on it to submit
        # Proposing again is refused rather than emptying what was typed.
        self.client.patch(f"/construction/draws/{did}", json={"lines": [{"lineId": ids["site"], "amount": 100}]})
        self.assertEqual(self.client.post(f"/construction/draws/{did}/propose").status_code, 424)
        self.assertEqual(self.get(did)["amount"], 100.0)
        self.books = True
        r = self.client.post(f"/construction/draws/{did}/propose")
        self.assertEqual((r.status_code, r.json()["amount"]), (200, 42000.0))
        # An unmapped job proposes nothing either.
        job = self.db.get(models.ConstructionProject, "pa")
        job.intacct_project_id = ""
        self.db.commit()
        self.assertEqual(self.get(did)["mapped"], False)

    def test_vendors_that_billed_with_no_lien_waiver_are_listed(self):
        self.as_(MGR_A)
        self.budget()
        self.client.post("/construction/projects/pa/commitments", json={"vendor_id": "V-100", "amount": 45000, "cost_code": "02-100", "title": "Grading"})
        did = self.start().json()["id"]
        self.assertEqual(self.get(did)["waiversMissing"],
                         [{"vendorId": "V-100", "vendorName": "Acme Grading", "billed": 30000.0, "none": True, "gap": 30000.0}])
        c = self.db.query(models.ConstructionCommitment).one()
        self.client.post(f"/construction/commitments/{c.id}/waivers", json={"kind": "conditional_progress", "through_on": "2026-10-31"})
        self.assertEqual(self.get(did)["waiversMissing"], [])

    def test_the_rules_by_themselves(self):
        D = lambda n, status, lines: models.ConstructionDraw(number=n, status=status, lines=lines)   # noqa: E731
        all_ = [D(1, "funded", [{"lineId": "a", "amount": 10}, {"lineId": "b", "amount": 5}]), D(2, "submitted", [{"lineId": "a", "amount": 4}]),
                D(3, "void", [{"lineId": "a", "amount": 99}]), D(4, "draft", [{"lineId": "a", "amount": 1}])]
        self.assertEqual(construction_draws.previously_drawn(all_), {"a": 14.0, "b": 5.0})
        self.assertEqual(construction_draws.previously_drawn(all_, before_number=2), {"a": 10.0, "b": 5.0})
        B = lambda i, code, label, amount: models.ConstructionBudgetLine(id=i, cost_code=code, label=label, amount=amount)   # noqa: E731
        lines = [B("a", "02-100", "Sitework", 50), B("b", "", "Contingency", 5)]
        actual = {"rows": [{"code": "02-100", "amount": 12.0}]}
        self.assertEqual(construction_draws.propose(lines, actual, {"a": 14.0}), [
            {"lineId": "a", "code": "02-100", "label": "Sitework", "amount": 0.0},              # already drawn past what posted: never negative
            {"lineId": "b", "code": "", "label": "Contingency", "amount": 0.0}])
        self.assertEqual(construction_draws.propose(lines, None, {})[0]["amount"], 0.0)
        # A line whose budget line was voided since stays on the draw, marked gone.
        v = construction_draws.view(D(5, "draft", [{"lineId": "zz", "code": "09", "label": "Paint", "amount": 3}]), lines, all_, actual)
        self.assertEqual([(r["label"], r.get("gone", False), r["budget"]) for r in v["rows"]], [("Sitework", False, 50.0), ("Contingency", False, 5.0), ("Paint", True, None)])
