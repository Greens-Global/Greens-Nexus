"""Underwriting demo deals (Neil, 12/10/2026) - routers/underwriting.py on a
throwaway database.

  * a demo deal is its adder's alone: nobody else lists it, opens it, saves
    to it, finds it in search or the Nexus MCP, or names it in a chip - the
    same "not found" as a deal that is not there;
  * a demo is never tied to one of our places, at creation or later;
  * Remove Demo Deals moves the caller's own demos to the Trash (they come
    back like any deal) and touches nobody else's or any real deal.

Run with: python -m pytest test_underwriting_demos.py -q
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
import nexus_mcp_tools  # noqa: E402
import record_kinds  # noqa: E402
from auth import get_current_user  # noqa: E402

ANA, BO = "ana.demo@example.com", "bo.demo@example.com"
MODEL = {"v": 1, "purchase": {"price": 5_000_000}}


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        try:
            db.add(models.NexusGroup(id="uw-demo-e", name="uw-demo-e", allowed_modules="underwriting:editor"))
            for e in (ANA, BO):
                db.add(models.NexusGroupMember(group_id="uw-demo-e", email=e))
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

    def as_(self, email):
        user = {"email": email, "role": "employee", "level": 1}
        main.app.dependency_overrides[get_current_user] = lambda: dict(user)
        return self.client

    def user(self, email):
        return {"email": email, "role": "employee", "level": 1}

    def make(self, email, name, demo):
        r = self.as_(email).post("/underwriting/deals", json={
            "name": name, "kind": "development", "model": MODEL, "results": {}, "demo": demo})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def listed(self, email, trash=False):
        r = self.as_(email).get("/underwriting/trash" if trash else "/underwriting/deals")
        self.assertEqual(r.status_code, 200, r.text)
        return {d["id"]: d for d in r.json()["deals"]}

    def test_a_demo_is_its_adders_alone(self):
        demo = self.make(ANA, "Zephyr Demo Storage", True)
        did, sid = demo["deal"]["id"], demo["scenarios"][0]["id"]
        real = self.make(ANA, "Zephyr Real Storage", False)["deal"]["id"]
        self.assertTrue(demo["deal"]["demo"])

        mine = self.listed(ANA)
        self.assertTrue(mine[did]["demo"])
        self.assertIn(real, mine)
        self.assertEqual(self.as_(ANA).get(f"/underwriting/deals/{did}").status_code, 200)
        self.assertEqual(self.as_(ANA).get(f"/underwriting/deals/{did}").json()["activity"][0]["action"], "demo_added")

        theirs = self.listed(BO)
        self.assertNotIn(did, theirs)
        self.assertIn(real, theirs)
        c = self.as_(BO)
        for method, path, body in (
                ("get", f"/underwriting/deals/{did}", None),
                ("patch", f"/underwriting/deals/{did}", {"rev": 1, "name": "Mine Now"}),
                ("post", f"/underwriting/deals/{did}/trash", None),
                ("post", f"/underwriting/deals/{did}/scenarios", {"name": "Copy", "model": MODEL, "results": {}}),
                ("put", f"/underwriting/scenarios/{sid}", {"rev": 1, "model": MODEL, "results": {}}),
                ("put", f"/underwriting/deals/{did}/market", {"rev": 0, "market": {}}),
                ("get", f"/underwriting/packages?deal_id={did}", None)):
            r = getattr(c, method)(path, **({"json": body} if body is not None else {}))
            self.assertEqual(r.status_code, 404, f"{method} {path}: {r.text}")

        db = database.SessionLocal()
        try:
            self.assertIsNotNone(record_kinds._get_deal(db, self.user(ANA), did))
            self.assertIsNone(record_kinds._get_deal(db, self.user(BO), did))
            self.assertEqual([r["id"] for r in record_kinds._find_deal(db, self.user(BO), "zephyr", 10)], [real])
            self.assertEqual({r["id"] for r in record_kinds._find_deal(db, self.user(ANA), "zephyr", 10)}, {did, real})
            seen = {d["id"] for d in nexus_mcp_tools._uw_deals({"query": "zephyr"}, self.user(BO), db)["deals"]}
            self.assertEqual(seen, {real})
            with self.assertRaises(Exception):
                nexus_mcp_tools._uw_deal({"id": did}, self.user(BO), db)
        finally:
            db.close()

    def test_a_demo_is_never_tied_to_one_of_our_places(self):
        r = self.as_(ANA).post("/underwriting/deals", json={
            "name": "Tied Demo", "kind": "acquisition", "model": MODEL, "results": {}, "demo": True,
            "facilityId": "fac-x"})
        self.assertEqual(r.status_code, 422)
        did = self.make(ANA, "Loose Demo", True)["deal"]["id"]
        r = self.as_(ANA).patch(f"/underwriting/deals/{did}", json={"rev": 1, "propertyAssetId": "prop-x"})
        self.assertEqual(r.status_code, 422)
        self.assertEqual(self.as_(ANA).patch(f"/underwriting/deals/{did}", json={"rev": 1, "name": "Renamed Demo"})
                         .status_code, 200)

    def test_remove_demo_deals_takes_only_the_callers_demos_to_the_trash(self):
        a1 = self.make(ANA, "Remove One", True)["deal"]["id"]
        a2 = self.make(ANA, "Remove Two", True)["deal"]["id"]
        keep = self.make(ANA, "Keep Real", False)["deal"]["id"]
        bo = self.make(BO, "Bo Demo", True)["deal"]["id"]

        r = self.as_(ANA).post("/underwriting/demos/trash")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue({a1, a2} <= set(r.json()["trashed"]))
        self.assertNotIn(keep, r.json()["trashed"])
        live = self.listed(ANA)
        self.assertNotIn(a1, live)
        self.assertIn(keep, live)
        self.assertIn(a1, self.listed(ANA, trash=True))
        self.assertNotIn(a1, self.listed(BO, trash=True))
        self.assertIn(bo, self.listed(BO))
        self.assertEqual(self.as_(ANA).post(f"/underwriting/deals/{a1}/restore").status_code, 200)
        self.assertIn(a1, self.listed(ANA))


if __name__ == "__main__":
    unittest.main()
