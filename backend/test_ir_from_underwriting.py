"""Start the Raise (Neil, 12/10/2026) - routers/ir_underwriting.py on a throwaway database.

  * the raise is offered once the Underwriting deal is Under Contract (or
    Closed), never for a demo deal, and never twice for one deal;
  * starting one needs Investor Relations at Editor AND the Underwriting
    grant - either alone is refused;
  * the plan kept on the Investor Relations deal is read only by people who
    ALSO hold the Underwriting grant; the deal list never carries it;
  * the plan's headline is the scenario's own as Underwriting saved it, and a
    scenario changed since it was looked at is a 409;
  * the waterfall is the deal's own editable tiers, cleaned and in order;
  * Update From Underwriting keeps the plan again and leaves the terms alone;
  * someone without Investor Relations hears nothing on the Underwriting deal;
  * the record kind "investment" is found and named by Investor Relations'
    own read gate.

Run with: python -m pytest test_ir_from_underwriting.py -q
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import record_kinds as RK  # noqa: E402
from auth import get_current_user  # noqa: E402

BOTH, IR_ONLY, UW_ONLY, IR_READ_UW, GUEST = (
    "both.raise@example.com", "ironly.raise@example.com", "uwonly.raise@example.com",
    "irread.raise@example.com", "guest.raise@outside.com")
LEVEL = {BOTH: 3, IR_ONLY: 3, UW_ONLY: 3, IR_READ_UW: 2, GUEST: 1}
MODEL = {"v": 1, "purchase": {"price": 5_000_000}}
HEAD = {"price": 5_000_000, "equity": 2_000_000, "leveredIrr": 0.152, "verdict": "pursue"}
WATER = {"lpPct": 90, "tiers": [{"hurdlePct": None, "promotePct": 35}, {"hurdlePct": 15, "promotePct": 20},
                                {"hurdlePct": 8, "promotePct": 0}]}
PLAN = {"lpEquity": 1_800_000, "sponsorEquity": 200_000, "lpIrr": 0.141, "lpMultiple": 1.92,
        "years": [{"y": 2, "noi": 420_000, "debtService": 250_000, "cashFlow": 150_000, "toInvestors": 120_000, "toSponsor": 30_000},
                  {"y": 1, "noi": 400_000.123456, "debtService": 250_000, "cashFlow": 130_000, "toInvestors": 100_000, "toSponsor": 30_000},
                  {"y": 99, "noi": 1}, "junk"]}


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        try:
            for gid, modules, emails in (
                    ("g-both", "investor-relations:editor,underwriting:editor", [BOTH]),
                    ("g-ir", "investor-relations:editor", [IR_ONLY]),
                    ("g-uw", "underwriting:editor", [UW_ONLY]),
                    ("g-irread", "investor-relations:viewer,underwriting:viewer", [IR_READ_UW]),
                    ("g-guest", "investor-relations:editor,underwriting:editor", [GUEST])):
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=modules))
                for e in emails:
                    db.add(models.NexusGroupMember(group_id=gid, email=e))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        cls.client = TestClient(main.app)

    @classmethod
    def tearDownClass(cls):
        main.app.dependency_overrides.pop(get_current_user, None)
        try:
            os.unlink(_tmp_db.name)
        except OSError:
            pass

    def user(self, email):
        u = {"email": email, "role": "employee", "level": LEVEL[email]}
        if email == GUEST:
            u["external"] = True
        return u

    def as_(self, email):
        u = self.user(email)
        main.app.dependency_overrides[get_current_user] = lambda: dict(u)
        return self.client

    def deal(self, name="Maple Street Storage", status="contract", **extra):
        c = self.as_(BOTH)
        r = c.post("/underwriting/deals", json={"name": name, "kind": "acquisition", "state": "ca", "model": MODEL,
                                                 "results": HEAD, **extra})
        self.assertEqual(r.status_code, 200, r.text)
        made = r.json()
        if status != "screening":
            p = c.patch(f"/underwriting/deals/{made['deal']['id']}", json={"rev": made["deal"]["rev"], "status": status})
            self.assertEqual(p.status_code, 200, p.text)
        return made["deal"]["id"], made["scenarios"][0]

    def body(self, sc, **over):
        return {"scenarioId": sc["id"], "scenarioRev": sc["rev"], "name": "Maple Street Storage, LLC",
                "strategy": "Acquisition", "propertyName": "Fresno, CA",
                "terms": {"targetRaise": 1_800_000, "targetIrrPct": 14.1, "holdPeriodYears": 7},
                "waterfall": WATER, "plan": PLAN, **over}

    # ── offered once under contract ───────────────────────────────────────

    def test_offered_only_under_contract_to_someone_who_may_change_both(self):
        did, sc = self.deal(status="screening")
        self.assertFalse(self.as_(BOTH).get(f"/investor-relations/underwriting/{did}").json()["canStart"])
        r = self.as_(BOTH).post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc))
        self.assertEqual(r.status_code, 409, r.text)
        did, sc = self.deal(name="Oak Lane Storage")
        got = self.as_(BOTH).get(f"/investor-relations/underwriting/{did}").json()
        self.assertEqual((got["irView"], got["canStart"], got["fund"]), (True, True, None))
        # Investor Relations read only: the line, never the offer.
        self.assertFalse(self.as_(IR_READ_UW).get(f"/investor-relations/underwriting/{did}").json()["canStart"])
        # No Investor Relations: nothing at all, not even whether one started.
        self.assertEqual(self.as_(UW_ONLY).get(f"/investor-relations/underwriting/{did}").json(),
                         {"irView": False, "fund": None, "canStart": False})

    def test_either_grant_alone_is_refused(self):
        did, sc = self.deal(name="Birch Storage")
        for who in (IR_ONLY, UW_ONLY, IR_READ_UW, GUEST):
            r = self.as_(who).post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc))
            self.assertIn(r.status_code, (401, 403), (who, r.text))
        self.assertEqual(self.as_(IR_ONLY).get(f"/investor-relations/underwriting/{did}").status_code, 403)

    def test_a_demo_is_never_raised(self):
        did, sc = self.deal(name="Demo Storage", demo=True)
        r = self.as_(BOTH).post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc))
        self.assertEqual(r.status_code, 409, r.text)
        self.assertFalse(self.as_(BOTH).get(f"/investor-relations/underwriting/{did}").json()["canStart"])

    # ── the start ─────────────────────────────────────────────────────────

    def test_start_keeps_the_saved_scenario_and_only_the_ticked_terms(self):
        did, sc = self.deal(name="Cedar Storage", status="closed", propertyAssetId="")
        c = self.as_(BOTH)
        stale = c.post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc, scenarioRev=sc["rev"] + 5))
        self.assertEqual(stale.status_code, 409, stale.text)
        r = c.post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc))
        self.assertEqual(r.status_code, 201, r.text)
        fid = r.json()["id"]
        again = c.post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc))
        self.assertEqual(again.status_code, 409, again.text)

        db = database.SessionLocal()
        try:
            f = db.get(models.IrFund, fid)
            self.assertEqual((f.uw_deal_id, f.uw_scenario_id, f.status), (did, sc["id"], "raising"))
            self.assertEqual((f.target_raise, f.target_irr_pct, f.hold_period_years), (1_800_000, 14.1, 7))
            self.assertEqual((f.preferred_return_pct, f.gp_promote_pct), (8.0, 20.0))   # not ticked: IR's own defaults
            self.assertEqual(f.fund_manager_email, BOTH)
            self.assertEqual(f.underwritten["headline"], HEAD)                          # the scenario's own, as saved
            self.assertEqual([y["y"] for y in f.underwritten["years"]], [1, 2])         # cleaned and in order
            self.assertEqual(f.underwritten["years"][0]["noi"], 400_000.1235)
            self.assertEqual([t["hurdlePct"] for t in f.waterfall["tiers"]], [8, 15, None])
            self.assertEqual(f.waterfall["from"], "underwriting")
            trail = [a.action for a in db.query(models.UwActivity).filter(models.UwActivity.deal_id == did)]
            self.assertIn("raise_started", trail)
        finally:
            db.close()

        line = c.get(f"/investor-relations/underwriting/{did}").json()
        self.assertEqual((line["fund"]["id"], line["canStart"]), (fid, False))
        # The list carries where it came from and the waterfall - never the plan.
        row = next(x for x in c.get("/investor-relations/funds").json() if x["id"] == fid)
        self.assertEqual(row["uwDealId"], did)
        self.assertTrue(row["uwKeptAt"])
        self.assertNotIn("underwritten", row)
        self.assertNotIn("years", str(row))

    def test_a_bad_waterfall_or_term_is_refused(self):
        did, sc = self.deal(name="Dogwood Storage")
        c = self.as_(BOTH)
        two_open = {"lpPct": 90, "tiers": [{"hurdlePct": None, "promotePct": 20}, {"hurdlePct": None, "promotePct": 30}]}
        self.assertEqual(c.post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc, waterfall=two_open)).status_code, 422)
        self.assertEqual(c.post(f"/investor-relations/underwriting/{did}/raise",
                                json=self.body(sc, terms={"preferredReturnPct": 140})).status_code, 422)
        self.assertEqual(c.post(f"/investor-relations/underwriting/{did}/raise",
                                json=self.body(sc, terms={"targetRaise": "lots"})).status_code, 422)
        self.assertEqual(c.post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc, name="  ")).status_code, 422)
        # Waterfall unticked: none kept.
        r = c.post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc, waterfall=None))
        self.assertEqual(r.status_code, 201, r.text)
        row = next(x for x in c.get("/investor-relations/funds").json() if x["id"] == r.json()["id"])
        self.assertIsNone(row["waterfall"])

    # ── the plan, on the Investor Relations deal ──────────────────────────

    def test_the_plan_is_for_people_who_also_have_underwriting(self):
        did, sc = self.deal(name="Elm Storage")
        fid = self.as_(BOTH).post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc)).json()["id"]
        both = self.as_(BOTH).get(f"/investor-relations/funds/{fid}/underwritten")
        self.assertEqual(both.status_code, 200, both.text)
        self.assertEqual((both.json()["deal"]["id"], both.json()["deal"]["statusLabel"], both.json()["canUpdate"]),
                         (did, "Under Contract", True))
        read = self.as_(IR_READ_UW).get(f"/investor-relations/funds/{fid}/underwritten")
        self.assertEqual((read.status_code, read.json()["canUpdate"]), (200, False))
        for who in (IR_ONLY, UW_ONLY, GUEST):
            self.assertEqual(self.as_(who).get(f"/investor-relations/funds/{fid}/underwritten").status_code, 403, who)

    def test_update_keeps_the_plan_again_and_leaves_the_terms(self):
        did, sc = self.deal(name="Fir Storage")
        c = self.as_(BOTH)
        fid = c.post(f"/investor-relations/underwriting/{did}/raise", json=self.body(sc)).json()["id"]
        new_head = {**HEAD, "leveredIrr": 0.17}
        saved = c.put(f"/underwriting/scenarios/{sc['id']}", json={"rev": sc["rev"], "model": MODEL, "results": new_head})
        self.assertEqual(saved.status_code, 200, saved.text)
        rev = saved.json()["scenario"]["rev"]
        self.assertEqual(c.post(f"/investor-relations/funds/{fid}/underwritten",
                                json={"scenarioId": sc["id"], "scenarioRev": sc["rev"], "plan": PLAN}).status_code, 409)
        self.assertIn(self.as_(IR_READ_UW).post(f"/investor-relations/funds/{fid}/underwritten",
                                                json={"scenarioId": sc["id"], "scenarioRev": rev, "plan": PLAN}).status_code, (401, 403))
        r = self.as_(BOTH).post(f"/investor-relations/funds/{fid}/underwritten",
                                json={"scenarioId": sc["id"], "scenarioRev": rev, "plan": {**PLAN, "lpEquity": 1_900_000}})
        self.assertEqual(r.status_code, 200, r.text)
        plan = self.as_(BOTH).get(f"/investor-relations/funds/{fid}/underwritten").json()["plan"]
        self.assertEqual((plan["headline"]["leveredIrr"], plan["lpEquity"]), (0.17, 1_900_000))
        row = next(x for x in self.as_(BOTH).get("/investor-relations/funds").json() if x["id"] == fid)
        self.assertEqual(row["targetRaise"], 1_800_000)                                  # the terms are IR's own now

    # ── the record kind ───────────────────────────────────────────────────

    def test_an_investment_is_found_by_investor_relations_own_gate(self):
        did, sc = self.deal(name="Hawthorn Storage")
        fid = self.as_(BOTH).post(f"/investor-relations/underwriting/{did}/raise",
                                  json=self.body(sc, name="Hawthorn Storage, LLC")).json()["id"]
        db = database.SessionLocal()
        try:
            kind = RK.KINDS["investment"]
            for who, sees in ((BOTH, True), (IR_ONLY, True), (IR_READ_UW, True), (UW_ONLY, False), (GUEST, False)):
                found = [r["id"] for r in kind.find(db, self.user(who), "hawthorn", 8)]
                self.assertEqual(fid in found, sees, who)
                got = RK.resolve(db, self.user(who), [f"investment:{fid}"])[f"investment:{fid}"]
                self.assertEqual(bool(got), sees, who)
            row = RK.resolve(db, self.user(BOTH), [f"investment:{fid}"])[f"investment:{fid}"]
            self.assertEqual((row["title"], row["detail"]), ("Hawthorn Storage, LLC", "Fresno, CA · Investor Relations"))
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
