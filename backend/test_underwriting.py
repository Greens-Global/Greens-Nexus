"""Underwriting (Neil, 12/08/2026) - routers/underwriting.py on a throwaway
database.

  * the grant is the door: no grant = 403 on every route, Viewer reads and
    never writes, Editor builds, Full alone deletes from the Trash; an
    Administrator needs no grant; an outside guest is never let in;
  * a deal is created with its first scenario, and the list carries the base
    scenario's headline without sending a model;
  * a save carries the rev it was read with: a save against an older rev is
    a 409 that hands back the current copy, never an overwrite;
  * the base case cannot be removed; a deal is deleted only from the Trash;
  * the Library: a private item is its owner's alone, a shared one is
    everyone's to read and its owner's (or Full's) to change, and there is
    one default playbook per deal kind;
  * a model over the size cap is refused.

Run with: python -m pytest test_underwriting.py -q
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
from auth import get_current_user  # noqa: E402

NOBODY, VIEWER, EDITOR, EDITOR2, FULL, ADMIN, GUEST = (
    "nobody.uw@example.com", "viewer.uw@example.com", "editor.uw@example.com", "editor2.uw@example.com",
    "full.uw@example.com", "admin.uw@example.com", "guest.uw@outside.com")
MODEL = {"v": 1, "purchase": {"price": 5_000_000}}
HEAD = {"price": 5_000_000, "leveredIrr": 0.152, "verdict": "pursue"}


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        try:
            for gid, level, emails in (("uw-v", "viewer", [VIEWER]), ("uw-e", "editor", [EDITOR, EDITOR2, GUEST]),
                                       ("uw-f", "full", [FULL])):
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=f"underwriting:{level}"))
                for e in emails:
                    db.add(models.NexusGroupMember(group_id=gid, email=e))
            db.add(models.NexusEmployee(id="uw-emp-1", first_name="Edie", last_name="Tor", work_email=EDITOR))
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

    def as_(self, email, level=1, external=False):
        user = {"email": email, "role": "employee", "level": level}
        if external:
            user["external"] = True
        main.app.dependency_overrides[get_current_user] = lambda: dict(user)
        return self.client

    def deal(self, name="Maple Street Storage", **extra):
        body = {"name": name, "kind": "acquisition", "state": "ca", "model": MODEL, "results": HEAD, **extra}
        r = self.as_(EDITOR).post("/underwriting/deals", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    # ── the door ────────────────────────────────────────────────────────────

    def test_no_grant_no_entry(self):
        made = self.deal()
        sid = made["scenarios"][0]["id"]
        c = self.as_(NOBODY)
        for method, path in (("get", "/underwriting/me"), ("get", "/underwriting/deals"), ("get", "/underwriting/trash"),
                             ("get", f"/underwriting/deals/{made['deal']['id']}"), ("get", "/underwriting/library")):
            self.assertEqual(getattr(c, method)(path).status_code, 403, path)
        self.assertEqual(c.post("/underwriting/deals", json={"name": "X"}).status_code, 403)
        self.assertEqual(c.put(f"/underwriting/scenarios/{sid}", json={"rev": 1, "model": {}}).status_code, 403)

    def test_a_guest_is_never_let_in(self):
        self.assertEqual(self.as_(GUEST, external=True).get("/underwriting/deals").status_code, 403)

    def test_viewer_reads_and_never_writes(self):
        made = self.deal()
        did, sid = made["deal"]["id"], made["scenarios"][0]["id"]
        c = self.as_(VIEWER)
        self.assertEqual(c.get("/underwriting/me").json()["level"], "viewer")
        self.assertEqual(c.get(f"/underwriting/deals/{did}").status_code, 200)
        self.assertEqual(c.post("/underwriting/deals", json={"name": "X"}).status_code, 403)
        self.assertEqual(c.put(f"/underwriting/scenarios/{sid}", json={"rev": 1, "model": {}}).status_code, 403)
        self.assertEqual(c.patch(f"/underwriting/deals/{did}", json={"rev": 1, "status": "loi"}).status_code, 403)
        self.assertEqual(c.post(f"/underwriting/deals/{did}/trash").status_code, 403)
        self.assertEqual(c.post("/underwriting/library", json={"kind": "playbook", "name": "P"}).status_code, 403)

    def test_an_administrator_needs_no_grant(self):
        me = self.as_(ADMIN, level=4).get("/underwriting/me").json()
        self.assertTrue(me["canFull"])

    # ── deals and scenarios ─────────────────────────────────────────────────

    def test_create_list_and_open(self):
        made = self.deal("Cedar RV and Boat")
        d = made["deal"]
        self.assertEqual((d["state"], d["status"], d["rev"], d["scenarioCount"]), ("CA", "screening", 1, 1))
        self.assertEqual(d["createdByName"], "Edie Tor")
        self.assertEqual(d["baseScenarioId"], made["scenarios"][0]["id"])
        row = next(x for x in self.as_(VIEWER).get("/underwriting/deals").json()["deals"] if x["id"] == d["id"])
        self.assertEqual(row["headline"]["verdict"], "pursue")
        self.assertNotIn("model", row)
        full = self.as_(VIEWER).get(f"/underwriting/deals/{d['id']}").json()
        self.assertEqual(full["scenarios"][0]["model"], MODEL)
        self.assertEqual(full["activity"][0]["action"], "created")

    def test_a_save_against_an_older_rev_is_a_conflict(self):
        made = self.deal()
        sid = made["scenarios"][0]["id"]
        c = self.as_(EDITOR)
        r = c.put(f"/underwriting/scenarios/{sid}", json={"rev": 1, "model": {"v": 1, "a": 1}, "results": {"price": 1}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["scenario"]["rev"], 2)
        self.assertNotIn("model", r.json()["scenario"])
        stale = self.as_(EDITOR2).put(f"/underwriting/scenarios/{sid}", json={"rev": 1, "model": {"v": 1, "a": 2}})
        self.assertEqual(stale.status_code, 409)
        current = stale.json()["detail"]["current"]
        self.assertEqual((current["rev"], current["model"]), (2, {"v": 1, "a": 1}))
        again = self.as_(EDITOR2).put(f"/underwriting/scenarios/{sid}", json={"rev": 2, "model": {"v": 1, "a": 2}})
        self.assertEqual(again.json()["scenario"]["rev"], 3)

    def test_deal_details_carry_a_rev_and_a_status_change_is_on_the_trail(self):
        made = self.deal()
        did = made["deal"]["id"]
        c = self.as_(EDITOR)
        ok = c.patch(f"/underwriting/deals/{did}", json={"rev": 1, "status": "loi", "city": "Fresno"})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual((ok.json()["deal"]["status"], ok.json()["deal"]["rev"]), ("loi", 2))
        self.assertEqual(c.patch(f"/underwriting/deals/{did}", json={"rev": 1, "status": "closed"}).status_code, 409)
        self.assertEqual(c.patch(f"/underwriting/deals/{did}", json={"rev": 2, "status": "sold"}).status_code, 422)
        trail = c.get(f"/underwriting/deals/{did}").json()["activity"]
        self.assertTrue(any(a["action"] == "status" and "loi" in a["detail"] for a in trail))

    def test_scenarios_and_the_base_case(self):
        made = self.deal()
        did, base = made["deal"]["id"], made["scenarios"][0]["id"]
        c = self.as_(EDITOR)
        add = c.post(f"/underwriting/deals/{did}/scenarios", json={"name": "Phase Two Delayed", "model": MODEL, "results": HEAD})
        self.assertEqual(add.status_code, 200, add.text)
        other = add.json()["scenario"]["id"]
        self.assertEqual(c.delete(f"/underwriting/scenarios/{base}").status_code, 409)
        self.assertEqual(c.post(f"/underwriting/scenarios/{other}/base").json()["baseScenarioId"], other)
        self.assertEqual(c.delete(f"/underwriting/scenarios/{other}").status_code, 409)
        self.assertEqual(c.delete(f"/underwriting/scenarios/{base}").status_code, 200)
        full = c.get(f"/underwriting/deals/{did}").json()
        self.assertEqual([s["id"] for s in full["scenarios"]], [other])
        self.assertEqual(full["deal"]["baseScenarioId"], other)

    def test_deleted_only_from_the_trash_and_only_by_full(self):
        made = self.deal("Short Lived")
        did = made["deal"]["id"]
        self.assertEqual(self.as_(FULL).delete(f"/underwriting/deals/{did}").status_code, 404)   # live: not in the Trash
        self.assertEqual(self.as_(EDITOR).post(f"/underwriting/deals/{did}/trash").status_code, 200)
        self.assertNotIn(did, [d["id"] for d in self.as_(EDITOR).get("/underwriting/deals").json()["deals"]])
        self.assertIn(did, [d["id"] for d in self.as_(EDITOR).get("/underwriting/trash").json()["deals"]])
        sid = made["scenarios"][0]["id"]
        self.assertEqual(self.as_(EDITOR).put(f"/underwriting/scenarios/{sid}", json={"rev": 1, "model": {}}).status_code, 404)
        self.assertEqual(self.as_(EDITOR).delete(f"/underwriting/deals/{did}").status_code, 403)
        self.assertEqual(self.as_(EDITOR).post(f"/underwriting/deals/{did}/restore").status_code, 200)
        self.assertEqual(self.as_(EDITOR).post(f"/underwriting/deals/{did}/trash").status_code, 200)
        self.assertEqual(self.as_(FULL).delete(f"/underwriting/deals/{did}").status_code, 200)
        self.assertEqual(self.as_(FULL).get(f"/underwriting/deals/{did}").status_code, 404)
        db = database.SessionLocal()
        try:
            self.assertEqual(db.query(models.UwScenario).filter(models.UwScenario.deal_id == did).count(), 0)
        finally:
            db.close()

    def test_a_model_over_the_cap_is_refused(self):
        made = self.deal()
        sid = made["scenarios"][0]["id"]
        big = {"v": 1, "thesis": "x" * 700_000}
        self.assertEqual(self.as_(EDITOR).put(f"/underwriting/scenarios/{sid}", json={"rev": 1, "model": big}).status_code, 413)

    # ── the Library ─────────────────────────────────────────────────────────

    def test_library_private_shared_and_default(self):
        c = self.as_(EDITOR)
        mine = c.post("/underwriting/library", json={"kind": "expenses", "name": "My Expense Set", "data": {"rows": [1]}}).json()["item"]
        shared = c.post("/underwriting/library", json={"kind": "playbook", "name": "House Acquisition", "shared": True,
                                                      "isDefault": True, "defaultFor": "acquisition", "data": {"v": 1}}).json()["item"]
        self.assertTrue(mine["mine"])
        seen = {i["id"]: i for i in self.as_(EDITOR2).get("/underwriting/library").json()["items"]}
        self.assertNotIn(mine["id"], seen)
        self.assertIn(shared["id"], seen)
        self.assertFalse(seen[shared["id"]]["mine"])
        # Someone else's private item is not there; a shared one is its owner's or Full's to change.
        self.assertEqual(self.as_(EDITOR2).put(f"/underwriting/library/{mine['id']}", json={"name": "Hijack"}).status_code, 404)
        self.assertEqual(self.as_(EDITOR2).put(f"/underwriting/library/{shared['id']}", json={"name": "Hijack"}).status_code, 403)
        self.assertEqual(self.as_(EDITOR2).delete(f"/underwriting/library/{shared['id']}").status_code, 403)
        self.assertEqual(self.as_(FULL).put(f"/underwriting/library/{shared['id']}", json={"description": "Reviewed"}).status_code, 200)
        # One default playbook per deal kind among the shared ones.
        second = self.as_(EDITOR2).post("/underwriting/library", json={
            "kind": "playbook", "name": "House Acquisition 2", "shared": True, "isDefault": True,
            "defaultFor": "acquisition", "data": {"v": 1}}).json()["item"]
        items = {i["id"]: i for i in self.as_(VIEWER).get("/underwriting/library?kind=playbook").json()["items"]}
        self.assertTrue(items[second["id"]]["isDefault"])
        self.assertFalse(items[shared["id"]]["isDefault"])
        self.assertEqual(self.as_(EDITOR).delete(f"/underwriting/library/{mine['id']}").status_code, 200)
        self.assertEqual(self.as_(EDITOR).post("/underwriting/library", json={"kind": "nope", "name": "X"}).status_code, 422)


if __name__ == "__main__":
    unittest.main()
