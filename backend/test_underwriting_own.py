"""Underwriting: start from one of OUR OWN facilities (12/09/2026) -
routers/underwriting_own.py and underwriting_own.py on a throwaway database.

  * the facilities are Operations' to give: someone with Underwriting and no
    way into Operations gets an empty list and "not found", never a name;
    a facility access rule narrows the list;
  * the unit mix is an AGGREGATE - by size and type, dollars from Cubby's
    cents, mailboxes left out - and never carries a tenant's name or a unit
    number;
  * it is filed as a DRAFT reading: no deal, scenario or market study
    changes; asked for twice with nothing changed, it is one reading;
  * a deal is tied to a facility, or to a property, only by someone who
    could open that place - and someone who could not still edits the deal;
  * the property's address is given only to someone who could open it in
    Asset Management (a private one is an officer's alone).

Run with: python -m pytest test_underwriting_own.py -q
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
import underwriting_own as own  # noqa: E402
from auth import get_current_user  # noqa: E402

VIEWER, EDITOR, OPS = "viewer.ow@example.com", "editor.ow@example.com", "ops.ow@example.com"
ADMIN = "admin.ow@example.com"
F1, F2 = "fac-cedar", "fac-desert"
TENANT = "Jordan Averyqz"


def _unit(fid, n, w, d, kind, status, rent=0, street=0, name=None, rentable=True):
    rr = {"unitId": n, "unitName": name or f"A{n}", "width": w, "depth": d, "pricingGroupName": kind, "status": status,
          "monthlyRentalAmount": rent, "standardRate": street, "customerName": TENANT if status == "RENTED" else "",
          "moveInDate": "2025-03-01"}
    un = {"unitId": n, "rentability": {"rentable": rentable, "unrentableReason": "" if rentable else "REPAIRS_REQUIRED"}}
    return models.CubbyUnit(id=f"{fid}:{n}", facility_id=fid, unit_id=str(n), unit_name=rr["unitName"], status=status,
                            customer_id="c1" if status == "RENTED" else "", data={"rentRoll": rr, "unit": un})


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        try:
            for gid, mods, email in (("ow-v", "underwriting:viewer", VIEWER), ("ow-e", "underwriting:editor", EDITOR),
                                     ("ow-o", "underwriting:editor,operations:viewer", OPS)):
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
                db.add(models.NexusGroupMember(group_id=gid, email=email))
            db.add(models.OpsAccessRule(id="ow-rule", subject_type="person", subject_id=OPS, facility_ids=[F1],
                                        tenant_details=False))
            db.add(models.CubbyFacility(facility_id=F1, name="Cedar Ridge Storage", enabled=True, time_zone="America/Boise",
                                        data={"latitude": 43.6, "longitude": -116.2}, synced_at="2026-12-08T18:30:00+00:00"))
            db.add(models.CubbyFacility(facility_id=F2, name="Desert Sky RV", enabled=True, data={}, synced_at=""))
            db.add_all([
                _unit(F1, 1, 10, 10, "Climate Controlled", "RENTED", rent=15000, street=17500),
                _unit(F1, 2, 10, 10, "Climate Controlled", "RENTED", rent=16000, street=17500),
                _unit(F1, 3, 10, 10, "Climate Controlled", "VACANT", street=17500),
                _unit(F1, 4, 10, 20, "Drive-Up", "RENTED", rent=21000, street=22000),
                _unit(F1, 5, 10, 20, "Drive-Up", "UNRENTABLE", street=22000, rentable=False),
                _unit(F1, 6, 1, 1, "Mailbox", "RENTED", rent=2000, street=2000, name="MB-6"),
                _unit(F2, 1, 12, 40, "RV Covered", "VACANT", street=30000),
            ])
            db.add(models.PropertyAsset(id="cedar-ridge", name="Cedar Ridge", asset_type="Self Storage", parent_id="",
                                        payload={"address": "4410 Cedar Ridge Road", "city": "Boise", "state": "ID",
                                                 "cubbyFacilityId": F1}))
            db.add(models.PropertyAsset(id="desert-sky", name="Desert Sky", asset_type="RV Storage", parent_id="",
                                        payload={"address": "9 Mesa Way", "city": "Mesa", "state": "AZ", "private": True,
                                                 "cubbyFacilityId": F2}))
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

    def as_(self, email, level=1, role="employee"):
        user = {"email": email, "role": role, "level": level}
        main.app.dependency_overrides[get_current_user] = lambda: dict(user)
        return self.client

    def deal(self, email=EDITOR, level=1, **extra):
        r = self.as_(email, level).post("/underwriting/deals", json={"name": "Cedar Ridge Expansion", "kind": "expansion",
                                                                     "model": {"v": 1}, "results": {}, **extra})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["deal"]

    # ── whose facilities ────────────────────────────────────────────────────

    def test_operations_decides_the_facilities(self):
        c = self.as_(EDITOR)                                   # Underwriting, and no way into Operations
        self.assertEqual(c.get("/underwriting/ops/own").json(), {"facilities": [], "assets": False})
        self.assertEqual(c.get(f"/underwriting/ops/own/{F1}").status_code, 404)
        did = self.deal()["id"]
        r = c.post(f"/underwriting/ops/own/{F1}/reading", json={"dealId": did})
        self.assertEqual(r.status_code, 404)
        self.assertNotIn("Cedar", r.text)

        rows = self.as_(OPS).get("/underwriting/ops/own").json()["facilities"]      # narrowed by a facility rule
        self.assertEqual([(f["id"], f["units"], f["rented"]) for f in rows], [(F1, 6, 4)])
        self.assertEqual(self.as_(OPS).get(f"/underwriting/ops/own/{F2}").status_code, 404)

        got = self.as_(ADMIN, 4, "administrator").get("/underwriting/ops/own").json()
        self.assertEqual([f["id"] for f in got["facilities"]], [F1, F2])
        # `assets` says only whether Asset Management is open to the caller, so the screen offers
        # "a property of ours" to someone its search could answer. OPS has Operations and no Asset Management.
        self.assertTrue(got["assets"])
        self.assertFalse(self.as_(OPS).get("/underwriting/ops/own").json()["assets"])

    def test_a_viewer_never_files(self):
        did = self.deal()["id"]
        r = self.as_(VIEWER, 2).post(f"/underwriting/ops/own/{F1}/reading", json={"dealId": did})
        self.assertEqual(r.status_code, 403)

    # ── what is read ────────────────────────────────────────────────────────

    def test_the_mix_is_an_aggregate_in_dollars(self):
        db = database.SessionLocal()
        try:
            rows = [(u.unit_name, u.data) for u in db.query(models.CubbyUnit).filter(models.CubbyUnit.facility_id == F1)]
        finally:
            db.close()
        m = own.mix(rows)
        self.assertEqual([(u["label"], u["count"], u["sf"], u["occupied"], u["rate"], u["streetRate"]) for u in m["units"]],
                         [("10x10 Climate Controlled", 3, 100, 2, 155.0, 175.0), ("10x20 Drive-Up", 2, 200, 1, 210.0, 220.0)])
        t = m["totals"]
        self.assertEqual((t["units"], t["occupied"], t["mailboxes"], t["offMarket"], round(t["sf"])), (5, 3, 1, 1, 700))

        r = own.reading("Cedar Ridge Storage", rows, synced_at="2026-12-08T18:30:00+00:00")
        facts = {f["key"]: f["value"] for f in r["facts"]}
        self.assertEqual((facts["unitCount"], facts["nrsf"], facts["physicalOccPct"]), (5, 700, 60.0))
        self.assertEqual(facts["economicOccPct"], round(100 * (150 + 160 + 210) / (175 * 3 + 220 * 2), 1))
        self.assertIn("as of 12/08/2026", r["units"][0]["source"])
        self.assertIn("1 mailbox left out", r["summary"])
        self.assertIn("1 unit is off the market", r["notes"][0]["text"])
        # The day is the facility's own: a sync at 1:15 AM UTC on the 9th was the evening of the 8th there.
        late = "2026-12-09T01:15:00+00:00"
        self.assertEqual(own.local_day(late, "America/Boise"), "2026-12-08")
        self.assertEqual(own.us_day(late), "12/08/2026")                         # no zone named = California's clock
        self.assertEqual(own.us_day(late, "Not/AZone"), "12/08/2026")
        self.assertEqual(own.us_day("2026-12-09T01:15:00"), "12/08/2026")        # a stamp with no zone mark is UTC
        self.assertEqual((own.local_day(""), own.us_day("soon")), ("", ""))
        self.assertIn("on 12/08/2026", own.reading("Cedar Ridge Storage", rows, synced_at=late, zone="America/Boise")["summary"])
        self.assertEqual(own.reading("Empty", [])["facts"], [])

    def test_filed_as_a_draft_and_never_a_tenant(self):
        c = self.as_(OPS)
        deal = self.deal(OPS, facilityId=F1)
        self.assertEqual(deal["facilityId"], F1)
        before = c.get(f"/underwriting/deals/{deal['id']}").json()

        r = c.post(f"/underwriting/ops/own/{F1}/reading", json={"dealId": deal["id"]})
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual((out["reading"]["source"], out["reading"]["status"], out["again"]), ("operations", "draft", False))
        self.assertEqual(out["package"]["sender"], "Operations")
        self.assertTrue(out["package"]["name"].startswith("Cedar Ridge Storage - Operations, "))
        self.assertEqual(out["package"]["files"], [])
        self.assertEqual(len(out["reading"]["data"]["units"]), 2)
        for leak in (TENANT, "customerName", "MB-6", "moveIn", "A1"):
            self.assertNotIn(leak, r.text)

        after = c.get(f"/underwriting/deals/{deal['id']}").json()            # a draft: nothing in the deal moved
        self.assertEqual(after["scenarios"], before["scenarios"])
        self.assertEqual((after["market"], after["marketRev"], after["deal"]["rev"]),
                         (before["market"], before["marketRev"], before["deal"]["rev"]))
        self.assertEqual(after["received"], {"packages": 1, "drafts": 1})

        again = c.post(f"/underwriting/ops/own/{F1}/reading", json={"dealId": deal["id"]}).json()
        self.assertTrue(again["again"])
        self.assertEqual(again["reading"]["id"], out["reading"]["id"])
        self.assertEqual(len(c.get(f"/underwriting/packages?deal_id={deal['id']}").json()["packages"]), 1)

        # The browser can never file one under Operations' name.
        r = c.post(f"/underwriting/packages/{out['package']['id']}/readings",
                   json={"source": "operations", "data": {"units": [{"label": "5x5", "count": 9}]}})
        self.assertEqual(r.status_code, 422)

    # ── the deal's own places ───────────────────────────────────────────────

    def test_a_deal_is_tied_to_a_place_only_by_someone_who_could_open_it(self):
        c = self.as_(EDITOR)
        for body in ({"facilityId": F1}, {"propertyAssetId": "cedar-ridge"}, {"facilityId": "no-such"}):
            r = c.post("/underwriting/deals", json={"name": "X", "model": {}, "results": {}, **body})
            self.assertEqual(r.status_code, 400, r.text)
            self.assertNotIn("Cedar", r.text)
        r = self.as_(OPS).post("/underwriting/deals", json={"name": "X", "model": {}, "results": {}, "facilityId": F2})
        self.assertEqual(r.status_code, 400)

        deal = self.deal(ADMIN, 4, facilityId=F1, propertyAssetId="cedar-ridge")
        self.assertEqual((deal["facilityId"], deal["propertyAssetId"]), (F1, "cedar-ridge"))
        # Someone outside Operations still works on the deal; they just cannot re-point it.
        r = self.as_(EDITOR).patch(f"/underwriting/deals/{deal['id']}", json={"rev": deal["rev"], "name": "Cedar Ridge Phase 2",
                                                                              "facilityId": F1})
        self.assertEqual(r.status_code, 200, r.text)
        d2 = r.json()["deal"]
        self.assertEqual((d2["name"], d2["facilityId"], d2["propertyAssetId"]), ("Cedar Ridge Phase 2", F1, "cedar-ridge"))
        r = self.as_(EDITOR).patch(f"/underwriting/deals/{deal['id']}", json={"rev": d2["rev"], "facilityId": F2})
        self.assertEqual(r.status_code, 400)
        r = self.as_(EDITOR).patch(f"/underwriting/deals/{deal['id']}", json={"rev": d2["rev"], "facilityId": ""})
        self.assertEqual(r.json()["deal"]["facilityId"], "")               # taking the tie off is always allowed

    def test_the_address_is_only_for_someone_who_could_open_the_property(self):
        got = self.as_(ADMIN, 4, "administrator").get(f"/underwriting/ops/own/{F1}").json()
        self.assertEqual((got["place"]["propertyAssetId"], got["place"]["city"], got["place"]["state"]),
                         ("cedar-ridge", "Boise", "ID"))
        self.assertIn("5 units in 2 types, 3 rented", got["summary"])

        got = self.as_(OPS).get(f"/underwriting/ops/own/{F1}").json()       # Operations, and no Asset Management
        self.assertEqual((got["place"]["propertyAssetId"], got["place"]["address"], got["place"]["city"]), ("", "", ""))

        # A private property is an officer's alone (property_links.can_see_private: tier 5, or an
        # officer's role) - a level-4 person who is not one gets the facility and no property.
        got = self.as_(ADMIN, 4, "manager").get(f"/underwriting/ops/own/{F2}")
        self.assertEqual(got.json()["place"]["propertyAssetId"], "")
        self.assertNotIn("Mesa", got.text)
        got = self.as_(ADMIN, 5, "owner").get(f"/underwriting/ops/own/{F2}").json()
        self.assertEqual(got["place"]["city"], "Mesa")


if __name__ == "__main__":
    unittest.main()
