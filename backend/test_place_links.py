"""
One Place (Neil, 12/05/2026) - place_links.py, routers/place_connections.py,
the place check in routers/property_assets._apply_changes.

  * a facility nobody confirmed still answers by the old match, so the release
    changes nothing on the day it ships;
  * a confirmed connection wins, and a facility a person connected is never
    handed to another property by the old match;
  * a parcel reads its lead property's facility and ledger entity;
  * one facility is one property, one work site is one property - the row save
    refuses a second holder and never names a property the saver cannot open;
  * a row saved without the keys keeps its connections;
  * the suggestions: Fairfield (East) and (West) are two fits, a parcel group
    is one, a work site is found by its map point or street address;
  * the confirm screen's routes: one pick is one row save and one Activity
    entry, a stale pick is refused, a viewer cannot pick, deals are listed
    only for Investor Relations.

Throwaway sqlite file, no network. Run: python -m pytest test_place_links.py -q
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import FastAPI                        # noqa: E402
from fastapi.testclient import TestClient          # noqa: E402

import cache                                       # noqa: E402
import database                                    # noqa: E402
import models                                      # noqa: E402
import place_links as PL                           # noqa: E402
import ticket_property_link as L                   # noqa: E402
from auth import get_current_user                  # noqa: E402
from routers import place_connections as PC        # noqa: E402
from routers import property_assets as PA          # noqa: E402

SUPER = {"email": "neil@greensglobal.com", "role": "owner", "level": 5}
ADMIN = {"email": "admin@greensglobal.com", "role": "administrator", "level": 4}
EDITOR = {"email": "editor@greensglobal.com", "role": "employee", "level": 1}
VIEWER = {"email": "viewer@greensglobal.com", "role": "employee", "level": 1}


def _prop(pid, name, **payload):
    parent = payload.pop("parentId", "")
    return models.PropertyAsset(id=pid, name=name, asset_type="Self-Storage", parent_id=parent,
                                payload={"kind": "property", "name": name, "parentId": parent, **payload})


class PlaceLinksTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except OSError:
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.PropertyAsset, models.PropertyRecord, models.PropertyActivityLog, models.PropertyWorkspaceMeta,
                  models.CubbyFacility, models.HrWorkSite, models.IrFund, models.NexusSetting, models.NexusEmployee,
                  models.NexusRole, models.NexusGroup, models.NexusGroupMember):
            self.db.query(m).execution_options(include_deleted=True).delete()
        for u in (SUPER, ADMIN, EDITOR, VIEWER):
            self.db.add(models.NexusEmployee(id=u["email"], first_name=u["email"].split("@")[0].title(), last_name="Test",
                                             work_email=u["email"], status="active", identity_type="internal"))
        self.db.add(models.NexusGroup(id="g-edit", name="Asset Editors", allowed_modules="property-asset:editor"))
        self.db.add(models.NexusGroupMember(group_id="g-edit", email=EDITOR["email"]))
        self.db.add(models.NexusGroup(id="g-view", name="Asset Viewers", allowed_modules="property-asset:viewer"))
        self.db.add(models.NexusGroupMember(group_id="g-view", email=VIEWER["email"]))
        self.db.add(_prop("tem", "Greens Storage Temecula", city="Temecula", address="41605 Elm St",
                          geo={"lat": 33.5, "lng": -117.15}))
        self.db.add(_prop("ffe", "Fairfield (East)", city="Fairfield", apn="100-1"))
        self.db.add(_prop("ffw", "Fairfield (West)", city="Fairfield", apn="100-2"))
        self.db.add(_prop("vcs", "Valley Center South", city="Valley Center", entityCode="67000"))
        self.db.add(_prop("vcn", "Valley Center North Parcel", city="Valley Center", parentId="vcs"))
        self.db.add(_prop("vault", "Hidden Hills Storage", private=True))
        self.db.add(models.PropertyAsset(id="truck", name="Ford F-150", asset_type="Vehicle",
                                         payload={"kind": "vehicle", "name": "Ford F-150"}))
        self.db.add(models.CubbyFacility(facility_id="fac_TEM", name="Greens Storage Temecula", enabled=True, data={}))
        self.db.add(models.CubbyFacility(facility_id="fac_FF", name="Greens Storage Fairfield", enabled=True, data={}))
        self.db.add(models.CubbyFacility(facility_id="fac_VC", name="Greens Storage Valley Center", enabled=True, data={}))
        self.db.add(models.CubbyFacility(facility_id="fac_OLD", name="Greens Storage Closed", enabled=False, data={}))
        self.db.add(models.HrWorkSite(id="ws-tem", name="Temecula Office", address="41605 Elm St, Temecula, CA",
                                      latitude="33.5001", longitude="-117.1501", radius_m=150))
        self.db.add(models.HrWorkSite(id="ws-hq", name="Head Office", address="910 S El Camino Real, San Clemente, CA"))
        self.db.add(models.IrFund(id="deal-vc", name="Greens Valley Center", intacct_entity="67000"))
        self.db.commit()
        cache.module_grants.invalidate()
        self._models = L._site_models
        L._site_models = lambda: []

    def tearDown(self):
        L._site_models = self._models
        self.db.close()

    def _get(self, pid):
        self.db.expire_all()
        return self.db.get(models.PropertyAsset, pid)

    def _save(self, user, pid, **patch):
        p = self._get(pid)
        row = {**(p.payload or {}), "id": p.id, "_rev": p.updated_at or None, **patch}
        return PA._apply_changes(PA.Changes(properties=PA.RowOps(upsert=[row])), self.db, user)

    def _client(self, user):
        app = FastAPI()
        app.include_router(PC.router)
        app.dependency_overrides[get_current_user] = lambda: dict(user)
        return TestClient(app)

    # ── Back from the Trash ──
    def test_a_restore_leaves_what_another_property_took_meanwhile(self):
        """01/01/2027: both rows came out holding the facility."""
        self._save(ADMIN, "tem", cubbyFacilityId="fac_FF", workSiteIds=["ws-tem", "ws-hq"], entityCode="66000", ledgerLocation="66000-1")
        self._save(ADMIN, "tem", deleted=True)
        out = self._save(ADMIN, "ffe", cubbyFacilityId="fac_FF", workSiteIds=["ws-hq"], entityCode="66000", ledgerLocation="66000-1")
        self.assertEqual(out["refused"], [])
        out = self._save(ADMIN, "tem", deleted=False)
        self.assertEqual(out["refused"], [])
        p = self._get("tem").payload
        self.assertEqual((p["cubbyFacilityId"], p["workSiteIds"], p["ledgerLocation"], p["deleted"]), ("", ["ws-tem"], "", False))
        self.assertEqual(self._get("ffe").payload["cubbyFacilityId"], "fac_FF")
        [note] = out["dropped"]
        self.assertEqual(note["id"], "tem")
        for words in ("Greens Storage Fairfield (Fairfield (East))", "Head Office", "books location 66000-1"):
            self.assertIn(words, note["message"])

    def test_a_restore_brings_back_what_nobody_took(self):
        self._save(ADMIN, "tem", cubbyFacilityId="fac_FF", workSiteIds=["ws-tem"])
        self._save(ADMIN, "tem", deleted=True)
        out = self._save(ADMIN, "tem", deleted=False)
        self.assertEqual((out["refused"], out["dropped"]), ([], []))
        p = self._get("tem").payload
        self.assertEqual((p["cubbyFacilityId"], p["workSiteIds"]), ("fac_FF", ["ws-tem"]))

    # ── The rule ──
    def test_an_unconfirmed_facility_still_answers_by_the_old_match(self):
        self.assertEqual(PL.property_for_facility(self.db, "fac_TEM").id, "tem")
        self.assertEqual(PL.facility_for_property(self.db, self._get("tem")), "fac_TEM")
        self.assertEqual(PL.facility_source(self.db, self._get("tem")), "matched")
        self.assertIsNone(PL.property_for_facility(self.db, "fac_FF"))          # no property is named Fairfield
        self.assertEqual(L.property_for_facility(self.db, "fac_TEM").id, "tem")  # the ticket module reads the same rule

    def test_a_confirmed_connection_wins_and_is_never_matched_elsewhere(self):
        self.assertEqual(self._save(ADMIN, "ffe", cubbyFacilityId="fac_TEM")["refused"], [])
        self.assertEqual(PL.property_for_facility(self.db, "fac_TEM").id, "ffe")
        self.assertEqual(PL.facility_source(self.db, self._get("ffe")), "confirmed")
        # Temecula is named like the facility, but a person gave it to another property.
        self.assertEqual(PL.facility_for_property(self.db, self._get("tem")), "")

    def test_a_property_with_its_own_facility_is_not_the_old_match_for_another(self):
        self._save(ADMIN, "tem", cubbyFacilityId="fac_FF")
        self.assertEqual(PL.property_for_facility(self.db, "fac_FF").id, "tem")
        self.assertIsNone(PL.property_for_facility(self.db, "fac_TEM"))
        self.assertEqual(PL.facility_for_property(self.db, self._get("tem")), "fac_FF")

    def test_a_parcel_reads_its_lead_propertys_facility_and_entity(self):
        self._save(ADMIN, "vcs", cubbyFacilityId="fac_VC")
        self.assertEqual(PL.facility_for_property(self.db, self._get("vcn")), "fac_VC")
        self.assertEqual(PL.entity_code(self.db, self._get("vcn")), "67000")
        self.assertEqual({p.id for p in PL.properties_for_entity(self.db, "67000")}, {"vcs", "vcn"})
        self.assertEqual(PL.marketing_site(self.db, self._get("vcn")), "Greens Valley Center")

    def test_the_override_map_is_still_read_until_someone_confirms(self):
        L.save_rules(self.db, {"facilityPropertyMap": {"fac_FF": "ffw"}}, ADMIN["email"])
        self.assertEqual(PL.property_for_facility(self.db, "fac_FF").id, "ffw")
        self._save(ADMIN, "ffe", cubbyFacilityId="fac_FF")
        self.assertEqual(PL.property_for_facility(self.db, "fac_FF").id, "ffe")

    # ── The row save ──
    def test_one_facility_is_one_property(self):
        self._save(ADMIN, "ffe", cubbyFacilityId="fac_FF")
        res = self._save(ADMIN, "ffw", cubbyFacilityId="fac_FF")
        self.assertEqual(res["refused"][0]["status"], 409)
        self.assertIn("already connected to Fairfield (East)", res["refused"][0]["message"])
        self.assertEqual(PL.confirmed_facility(self._get("ffw")), "")

    def test_a_refusal_never_names_a_property_the_saver_cannot_open(self):
        self._save(SUPER, "vault", cubbyFacilityId="fac_FF")
        res = self._save(EDITOR, "ffe", cubbyFacilityId="fac_FF")     # not an officer: private assets are hidden
        self.assertIn("another property", res["refused"][0]["message"])
        self.assertNotIn("Hidden Hills", res["refused"][0]["message"])

    def test_a_facility_must_be_in_cubby_and_only_a_property_takes_one(self):
        self.assertEqual(self._save(ADMIN, "ffe", cubbyFacilityId="fac_nope")["refused"][0]["status"], 400)
        self.assertEqual(self._save(ADMIN, "truck", cubbyFacilityId="fac_FF")["refused"][0]["status"], 400)
        self.assertEqual(self._save(ADMIN, "ffe", cubbyFacilityId=["fac_FF"])["refused"][0]["status"], 400)

    def test_a_row_saved_without_the_keys_keeps_its_connections(self):
        self._save(ADMIN, "tem", cubbyFacilityId="fac_TEM", workSiteIds=["ws-tem"])
        p = self._get("tem")
        row = {k: v for k, v in (p.payload or {}).items() if k not in (PL.FACILITY_KEY, PL.SITES_KEY)}
        row.update({"id": "tem", "_rev": p.updated_at, "city": "Temecula, CA"})
        res = PA._apply_changes(PA.Changes(properties=PA.RowOps(upsert=[row])), self.db, ADMIN)
        self.assertEqual(res["refused"], [])
        p = self._get("tem")
        self.assertEqual(p.payload["city"], "Temecula, CA")
        self.assertEqual(PL.confirmed_facility(p), "fac_TEM")
        self.assertEqual(PL.site_ids(p), ["ws-tem"])

    def test_one_batch_hands_a_facility_from_one_property_to_another(self):
        self._save(ADMIN, "ffe", cubbyFacilityId="fac_FF")
        a, b = self._get("ffe"), self._get("ffw")
        rows = [{**a.payload, "id": "ffe", "_rev": a.updated_at, "cubbyFacilityId": ""},
                {**b.payload, "id": "ffw", "_rev": b.updated_at, "cubbyFacilityId": "fac_FF"}]
        res = PA._apply_changes(PA.Changes(properties=PA.RowOps(upsert=rows)), self.db, ADMIN)
        self.assertEqual(res["refused"], [])
        self.assertEqual(PL.property_for_facility(self.db, "fac_FF").id, "ffw")

    def test_a_property_in_the_trash_holds_nothing(self):
        self._save(ADMIN, "ffe", cubbyFacilityId="fac_FF")
        self._save(ADMIN, "ffe", deleted=True)
        self.assertIsNone(PL.facility_owner(self.db, "fac_FF"))
        self.assertEqual(self._save(ADMIN, "ffw", cubbyFacilityId="fac_FF")["refused"], [])

    def test_one_work_site_is_one_property(self):
        self.assertEqual(self._save(ADMIN, "tem", workSiteIds=["ws-tem", "ws-tem", " "])["refused"], [])
        self.assertEqual(PL.site_ids(self._get("tem")), ["ws-tem"])
        self.assertEqual(PL.property_for_site(self.db, "ws-tem").id, "tem")
        res = self._save(ADMIN, "ffe", workSiteIds=["ws-tem"])
        self.assertEqual(res["refused"][0]["status"], 409)
        self.assertEqual(self._save(ADMIN, "ffe", workSiteIds=["ws-gone"])["refused"][0]["status"], 400)
        self.assertEqual(self._save(ADMIN, "ffe", workSiteIds="ws-hq")["refused"][0]["status"], 400)

    def test_a_lead_property_answers_for_its_parcels_sites(self):
        self._save(ADMIN, "vcn", workSiteIds=["ws-hq"])
        self.assertEqual(PL.sites_for_property(self.db, self._get("vcs")), ["ws-hq"])
        self.assertEqual(PL.sites_for_property(self.db, self._get("vcn")), ["ws-hq"])

    # ── Suggestions ──
    def test_fairfield_fits_two_properties_and_a_parcel_group_is_one(self):
        props = PL.live_properties(self.db)
        ff = PL.facility_fits(self.db, self.db.get(models.CubbyFacility, "fac_FF"), props)
        self.assertEqual({p.id for p, _ in ff}, {"ffe", "ffw"})
        vc = PL.facility_fits(self.db, self.db.get(models.CubbyFacility, "fac_VC"), props)
        self.assertEqual([p.id for p, _ in vc], ["vcs"])     # the parcel is read as its lead property
        tem = PL.facility_fits(self.db, self.db.get(models.CubbyFacility, "fac_TEM"), props)
        self.assertEqual([(p.id, why) for p, why in tem], [("tem", "same name")])

    def test_a_shared_parcel_number_fits_both_properties(self):
        L._site_models = lambda: [{"id": "greens-storage-fairfield", "name": "Greens Storage Fairfield",
                                   "apn": "1001", "cubbyFacilityId": "fac_FF"}]
        ffw = self._get("ffw")
        ffw.payload = {**ffw.payload, "apn": "100-1"}
        self.db.commit()
        fits = PL.facility_fits(self.db, self.db.get(models.CubbyFacility, "fac_FF"), PL.live_properties(self.db))
        self.assertEqual({p.id for p, _ in fits}, {"ffe", "ffw"})
        self.assertIn("parcel number", fits[0][1])

    def test_a_work_site_is_found_by_its_map_point_or_street_address(self):
        props = PL.live_properties(self.db)
        fits = PL.site_fits(self.db, self.db.get(models.HrWorkSite, "ws-tem"), props)
        self.assertEqual([(p.id, why) for p, why in fits], [("tem", "its map point is at this property")])
        tem = self._get("tem")
        tem.payload = {k: v for k, v in tem.payload.items() if k != "geo"}
        self.db.commit()
        fits = PL.site_fits(self.db, self.db.get(models.HrWorkSite, "ws-tem"), PL.live_properties(self.db))
        self.assertEqual([(p.id, why) for p, why in fits], [("tem", "same street address")])
        self.assertEqual(PL.site_fits(self.db, self.db.get(models.HrWorkSite, "ws-hq"), props), [])

    def test_a_deal_fits_the_property_on_its_ledger_entity(self):
        fits = PL.deal_fits(self.db, self.db.get(models.IrFund, "deal-vc"), PL.live_properties(self.db))
        self.assertEqual([(p.id, why) for p, why in fits], [("vcs", "same ledger entity")])

    # ── The confirm screen ──
    def test_the_overview_says_what_is_connected_what_is_used_and_what_fits(self):
        d = self._client(ADMIN).get("/property-assets/connections").json()
        fac = {f["id"]: f for f in d["facilities"]}
        self.assertNotIn("fac_OLD", fac)                                  # gone from Cubby, never connected
        self.assertIsNone(fac["fac_TEM"]["property"])
        self.assertEqual(fac["fac_TEM"]["uses"]["id"], "tem")             # the old match, not confirmed yet
        self.assertEqual({x["id"] for x in fac["fac_FF"]["fits"]}, {"ffe", "ffw"})
        self.assertIsNone(fac["fac_FF"]["uses"])
        self.assertEqual({s["id"] for s in d["workSites"]}, {"ws-tem", "ws-hq"})
        self.assertTrue(d["mayEdit"])
        self.assertNotIn("truck", {p["id"] for p in d["properties"]})     # a vehicle is not a place
        self.assertEqual(d["gaps"], {"properties": 6, "noCompany": 6, "noEntity": 4})
        self.assertEqual(d["deals"][0]["fits"][0]["id"], "vcs")

    def test_one_pick_is_one_row_save_and_one_activity_entry(self):
        c = self._client(EDITOR)
        r = c.post("/property-assets/connections/facility", json={"id": "fac_FF", "propertyId": "ffe", "expect": ""})
        self.assertEqual(r.status_code, 200, r.text)
        fac = {f["id"]: f for f in r.json()["facilities"]}
        self.assertEqual(fac["fac_FF"]["property"], {"id": "ffe", "name": "Fairfield (East)"})
        logs = [x.payload for x in self.db.query(models.PropertyActivityLog).all()]
        self.assertEqual(len(logs), 1)
        self.assertEqual(logs[0]["changes"], [{"field": "Cubby Facility", "from": "", "to": "Greens Storage Fairfield"}])
        self.assertEqual(logs[0]["user"], "Editor Test")
        # Move it: the first property is cleared and the second set, one entry each.
        r = c.post("/property-assets/connections/facility", json={"id": "fac_FF", "propertyId": "ffw", "expect": "ffe"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(PL.confirmed_facility(self._get("ffe")), "")
        self.assertEqual(PL.confirmed_facility(self._get("ffw")), "fac_FF")
        self.assertEqual(self.db.query(models.PropertyActivityLog).count(), 3)
        # Disconnect.
        r = c.post("/property-assets/connections/facility", json={"id": "fac_FF", "propertyId": "", "expect": "ffw"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIsNone(PL.facility_owner(self.db, "fac_FF"))

    def test_a_pick_made_on_a_stale_list_is_refused(self):
        c = self._client(EDITOR)
        c.post("/property-assets/connections/facility", json={"id": "fac_FF", "propertyId": "ffe", "expect": ""})
        r = c.post("/property-assets/connections/facility", json={"id": "fac_FF", "propertyId": "ffw", "expect": ""})
        self.assertEqual(r.status_code, 409)
        self.assertEqual(PL.property_for_facility(self.db, "fac_FF").id, "ffe")

    def test_a_property_holds_one_facility(self):
        c = self._client(EDITOR)
        c.post("/property-assets/connections/facility", json={"id": "fac_FF", "propertyId": "ffe", "expect": ""})
        r = c.post("/property-assets/connections/facility", json={"id": "fac_VC", "propertyId": "ffe", "expect": ""})
        self.assertEqual(r.status_code, 409)
        self.assertIn("Greens Storage Fairfield", r.json()["detail"])

    def test_a_work_site_pick_connects_moves_and_disconnects(self):
        c = self._client(EDITOR)
        r = c.post("/property-assets/connections/work-site", json={"id": "ws-tem", "propertyId": "tem", "expect": ""})
        self.assertEqual(r.status_code, 200, r.text)
        r = c.post("/property-assets/connections/work-site", json={"id": "ws-hq", "propertyId": "tem", "expect": ""})
        self.assertEqual(PL.site_ids(self._get("tem")), ["ws-tem", "ws-hq"])
        r = c.post("/property-assets/connections/work-site", json={"id": "ws-hq", "propertyId": "ffe", "expect": "tem"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(PL.site_ids(self._get("tem")), ["ws-tem"])
        self.assertEqual(PL.site_ids(self._get("ffe")), ["ws-hq"])
        r = c.post("/property-assets/connections/work-site", json={"id": "ws-hq", "propertyId": "", "expect": "ffe"})
        self.assertEqual(PL.site_ids(self._get("ffe")), [])

    def test_a_viewer_reads_and_cannot_pick_and_sees_no_deals(self):
        c = self._client(VIEWER)
        d = c.get("/property-assets/connections").json()
        self.assertFalse(d["mayEdit"])
        self.assertIsNone(d["deals"])
        r = c.post("/property-assets/connections/facility", json={"id": "fac_FF", "propertyId": "ffe", "expect": ""})
        self.assertEqual(r.status_code, 403)

    def test_a_private_property_is_never_named_or_moved_from_here(self):
        self._save(SUPER, "vault", cubbyFacilityId="fac_FF")
        c = self._client(EDITOR)
        d = c.get("/property-assets/connections").json()
        fac = {f["id"]: f for f in d["facilities"]}
        self.assertNotIn("vault", {p["id"] for p in d["properties"]})
        self.assertEqual(fac["fac_FF"]["property"], {"id": "", "name": "A property you cannot open", "hidden": True})
        opts = c.get("/property-assets/connections/options").json()
        self.assertTrue(next(f for f in opts["facilities"] if f["id"] == "fac_FF")["holder"]["hidden"])
        r = c.post("/property-assets/connections/facility", json={"id": "fac_FF", "propertyId": "ffe", "expect": "vault"})
        self.assertEqual(r.status_code, 403)
        r = c.post("/property-assets/connections/facility", json={"id": "fac_VC", "propertyId": "vault", "expect": ""})
        self.assertEqual(r.status_code, 404)


if __name__ == "__main__":
    unittest.main()
