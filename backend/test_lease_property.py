"""
A lease's property comes from Asset Management (Neil, 12/15/2026: "it should
really connect with asset management ... we shouldn't have to re-enter all
property details and it should be validated by that Google Maps setup as
always") - place_links.lease_label / lease_region / space_in / lease_fits,
routers/leasing (the save, GET /leasing/property-fits, POST
/leasing/property-ties) and POST /property-assets/{id}/map-link.

  * the label, the county and the suite are said one way - the cases in
    lease_place_cases.json, which the browser runs too;
  * a lease tied to a property is NAMED by the server from the property and
    the lease's own suite; someone who cannot open the property keeps the
    name it has;
  * the suggestions are rules: the street number the typed name leads with,
    then a word of the street or its initials; two places it could be are no
    suggestion; a parcel and its lead are one; a private property is never
    offered to someone who cannot open it; nothing for someone without Asset
    Management; only the leases inside the caller's entity access;
  * nothing is tied until a person sends it, one lease at a time under the
    single save's checks, and a lease that cannot be tied is skipped with its
    reason while the rest save;
  * Check It Now saves the link on the PROPERTY through Asset Management's
    own row save, with an Activity Log line.

Throwaway sqlite file, no network. Run: python -m pytest test_lease_property.py -q
"""
import json
import os
import tempfile
import unittest
from pathlib import Path

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import FastAPI                        # noqa: E402
from fastapi.testclient import TestClient          # noqa: E402

import cache                                       # noqa: E402
import database                                    # noqa: E402
import models                                      # noqa: E402
import place_links as PL                           # noqa: E402
import place_view as PV                            # noqa: E402
from auth import get_current_user                  # noqa: E402
from routers import accounting, leasing            # noqa: E402
from routers import property_assets as PA          # noqa: E402

CASES = json.loads((Path(__file__).parent / "lease_place_cases.json").read_text())

SUPER = {"email": "neil@greensglobal.com", "role": "owner", "level": 5}
ACCT = {"email": "acct@greensglobal.com", "role": "employee", "level": 1}             # accounting + asset editor
ACCT_ONLY = {"email": "books@greensglobal.com", "role": "employee", "level": 1}       # accounting editor, no Asset Management
LIMITED = {"email": "limited@greensglobal.com", "role": "employee", "level": 1}       # entity 15000 only
VIEW = {"email": "view@greensglobal.com", "role": "employee", "level": 1}             # viewer of both
PEOPLE = (SUPER, ACCT, ACCT_ONLY, LIMITED, VIEW)
MAPS = ("https://www.google.com/maps/place/910+S+El+Camino+Real,+San+Clemente,+CA+92672/@33.4189,-117.6123,17z/"
        "data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d33.4189!4d-117.6123")


def _prop(pid, name, **payload):
    parent = payload.pop("parentId", "")
    return models.PropertyAsset(id=pid, name=name, asset_type="Office", parent_id=parent, updated_at="2026-12-01T00:00:00+00:00",
                                payload={"id": pid, "kind": "property", "name": name, "parentId": parent, **payload})


def _lease(lid, name, entity="15000", **over):
    return models.Lease(id=lid, property_name=name, entity_code=entity, tenant_name=over.pop("tenant_name", "Acme Co"),
                        status="active", income_type=over.pop("income_type", "lease"), **over)


class LeasePropertyTests(unittest.TestCase):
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
        self.db = db = database.SessionLocal()
        for m in (models.PropertyAsset, models.PropertyRecord, models.PropertyActivityLog, models.PropertyWorkspaceMeta,
                  models.Lease, models.LeaseRate, models.NexusEmployee, models.NexusRole, models.NexusGroup,
                  models.NexusGroupMember, models.NexusAccessScope):
            db.query(m).execution_options(include_deleted=True).delete()
        for u in PEOPLE:
            db.add(models.NexusEmployee(id=u["email"], first_name=u["email"].split("@")[0].title(), last_name="Test",
                                        work_email=u["email"], status="active", identity_type="internal"))
        for gid, mods, who in (("g-ae", "accounting:editor", (ACCT, ACCT_ONLY, LIMITED)), ("g-av", "accounting:viewer", (VIEW,)),
                               ("g-pe", "property-asset:editor", (ACCT,)), ("g-pv", "property-asset:viewer", (LIMITED, VIEW))):
            db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
            for u in who:
                db.add(models.NexusGroupMember(group_id=gid, email=u["email"]))
        db.add(models.NexusAccessScope(id="s1", email=LIMITED["email"], module_id="accounting", scope_type="ledger", scope_id="15000"))
        db.add(_prop("sc", "San Clemente Office", address="910 S El Camino Real", city="San Clemente", state="CA", zip="92672",
                     county="Orange", entity="Greens SC, LLC"))
        db.add(_prop("ctr", "Center Ave Shops", address="7561-7563 Center Ave", city="Huntington Beach", county="Orange County"))
        db.add(_prop("ffe", "Fairfield (East)", address="5044 Peabody Rd", city="Fairfield"))
        db.add(_prop("ffw", "Fairfield (West)", address="5044 Peabody Rd", city="Fairfield"))
        db.add(_prop("vcs", "Valley Center South", address="28000 Valley Center Rd", city="Valley Center", county="San Diego",
                     entity="Greens VC, LLC"))
        db.add(_prop("vcn", "Valley Center North Parcel", parentId="vcs"))
        db.add(_prop("vce", "Valley Center (East)", parentId="vcs", address="29277 Valley Center Road", city="Valley Center"))
        db.add(_prop("ind", "Industrial Yard", address="120 Main St", city="Lake Elsinore"))
        db.add(_prop("vault", "Palisades House", address="26382 Palisades Dr", city="Capistrano Beach", private=True))
        db.add(_prop("gone", "Sold Building", address="102 Via Esplanade", city="San Clemente", deleted=True))
        db.add(models.PropertyAsset(id="truck", name="910 Ford", asset_type="Vehicle", payload={"kind": "vehicle", "name": "910 Ford"}))
        db.add(_lease("l-sc1", "910 SECR - Ste 201A, San Clemente"))
        db.add(_lease("l-sc2", "910 S. El Camino Real Suite 200", entity="12000", landlord="Sublandlord Inc"))
        db.add(_lease("l-ctr", "7563 Center Ave", entity="12000"))
        db.add(_lease("l-ff", "5044 Peabody Rd", entity="12000"))
        db.add(_lease("l-vc", "28000 VCR - Unit 4", entity="12000"))
        db.add(_lease("l-pal", "26382 Palisades Dr", entity="12000"))
        db.add(_lease("l-ind", "120 Industrial Circle", entity="12000"))
        db.add(_lease("l-none", "102 Via Esplanade", entity="12000"))
        db.add(_lease("l-int", "910 Note Receivable", entity="12000", income_type="interest"))
        db.add(_lease("l-tied", "Typed Before", entity="12000", property_asset_id="ctr"))
        db.commit()
        cache.module_grants.invalidate()

        async def fake_get(path, params):
            return {"ok": True, "entities": [{"code": "15000", "name": "Greens Escondido", "parent_code": None},
                                             {"code": "12000", "name": "Greens Global", "parent_code": None}]}

        async def nobody():
            return {}
        self._get, accounting._acct_get = accounting._acct_get, fake_get
        self._dir, leasing.customer_directory = leasing.customer_directory, nobody

    def tearDown(self):
        accounting._acct_get = self._get
        leasing.customer_directory = self._dir
        self.db.close()
        cache.module_grants.invalidate()

    def _client(self, user):
        app = FastAPI()
        app.include_router(leasing.router)
        app.include_router(PA.router)
        app.dependency_overrides[get_current_user] = lambda: dict(user)
        return TestClient(app)

    def _row(self, lid):
        self.db.expire_all()
        return self.db.get(models.Lease, lid)

    def _body(self, **over):
        return {"propertyName": "", "entityCode": "12000", "tenantName": "Acme Co", **over}

    # ── One way to say it ──
    def test_the_label_the_county_and_the_suite_follow_the_shared_cases(self):
        for c in CASES["label"]:
            self.assertEqual(PL.lease_label(c["name"], c["parts"], c["space"]), c["want"], c)
        for c in CASES["region"]:
            self.assertEqual(PL.lease_region({"county": c["county"]}), c["want"], c)
        for c in CASES["space"]:
            self.assertEqual(PL.space_in(c["text"]), c["want"], c)

    def test_a_parcel_with_no_street_reads_its_leads_address_whole(self):
        props = {p.id: p for p in PL.live_properties(self.db)}
        self.assertEqual(PL.address_parts(props["vcn"], props["vcs"])["address"], "28000 Valley Center Rd")
        self.assertEqual(PL.address_parts(props["vcn"], None)["address"], "")
        self.assertEqual(PL.address_parts(props["sc"], props["vcs"])["city"], "San Clemente")      # its own street: its own city
        east = PL.address_parts(props["vce"], props["vcs"])
        self.assertEqual((east["address"], east["county"]), ("29277 Valley Center Road", "San Diego"))   # no county of its own: its lead's
        self.assertEqual(PL.lease_region(east), "San Diego County")

    # ── The suggestions ──
    def _fit(self, typed, user=SUPER):
        props = leasing._openable(self.db, user)
        return [(p.id, why) for p, why in PL.lease_fits(typed, props)]

    def test_a_typed_name_fits_the_property_at_its_street_address(self):
        self.assertEqual(self._fit("910 SECR - Ste 201A, San Clemente"), [("sc", "same street address")])       # the street's initials
        self.assertEqual(self._fit("910 S. El Camino Real Suite 200"), [("sc", "same street address")])
        self.assertEqual(self._fit("7563 Center Ave"), [("ctr", "same street address")])                        # the far end of a range
        self.assertEqual(self._fit("28000 VCR - Unit 4"), [("vcs", "same street address")])                     # a parcel with no street: its lead answers
        self.assertEqual(self._fit("29277 VCR, Ste D, Valley Center"), [("vce", "same street address")])        # a parcel with its own street is its own answer
        self.assertEqual(self._fit("120 Industrial Circle"), [("ind", "same street number")])                   # said as only that
        self.assertEqual(len(self._fit("5044 Peabody Rd")), 2)                                                  # East and West: a person picks
        self.assertEqual(self._fit("918 S El Camino Real"), [])                                                 # a different number is a different place
        self.assertEqual(self._fit("102 Via Esplanade"), [])                                                    # only a deleted property is there
        self.assertEqual(self._fit("San Clemente Office"), [])                                                  # no street number, no guess
        self.assertEqual(self._fit(""), [])

    def test_the_fits_read_is_the_callers_leases_and_properties_only(self):
        out = self._client(SUPER).get("/leasing/property-fits").json()
        self.assertEqual(out["untied"], 8)                                             # not the interest row, not the tied lease
        self.assertEqual(out["fits"], {"l-sc1": "sc", "l-sc2": "sc", "l-ctr": "ctr", "l-vc": "vcs", "l-pal": "vault", "l-ind": "ind"})
        self.assertEqual(out["matched"], 6)
        row = next(r for r in out["rows"] if r["id"] == "l-sc1")
        self.assertEqual((row["space"], row["label"], row["sure"]), ("Ste 201A", "910 S El Camino Real, Ste 201A, San Clemente", True))
        self.assertFalse(next(r for r in out["rows"] if r["id"] == "l-ind")["sure"])
        acct = self._client(ACCT).get("/leasing/property-fits").json()
        self.assertNotIn("l-pal", acct["fits"])                                        # a private property is never offered
        self.assertEqual((acct["untied"], acct["matched"]), (8, 5))
        self.assertNotIn("Palisades House", json.dumps(acct))
        limited = self._client(LIMITED).get("/leasing/property-fits").json()
        self.assertEqual((limited["fits"], limited["untied"]), ({"l-sc1": "sc"}, 1))  # entity 15000 only
        self.assertEqual(self._client(ACCT_ONLY).get("/leasing/property-fits").json(),
                         {"fits": {}, "untied": 0, "matched": 0, "rows": []})          # no Asset Management: nothing

    # ── The save ──
    def test_a_lease_tied_to_a_property_is_named_from_it(self):
        c = self._client(ACCT)
        made = c.post("/leasing/leases", json=self._body(propertyAssetId="sc", space="  Ste   200 ")).json()
        self.assertEqual((made["propertyName"], made["region"], made["space"]),
                         ("910 S El Camino Real, Ste 200, San Clemente", "Orange County", "Ste 200"))
        again = c.put(f"/leasing/leases/{made['id']}", json=self._body(propertyAssetId="sc", space="Ste 210", propertyName="whatever the screen sent", region="OC")).json()
        self.assertEqual((again["propertyName"], again["region"]), ("910 S El Camino Real, Ste 210, San Clemente", "Orange County"))
        kept = c.put(f"/leasing/leases/{made['id']}", json=self._body(propertyName="x")).json()      # an older screen: no keys
        self.assertEqual((kept["propertyAssetId"], kept["space"], kept["propertyName"]), ("sc", "Ste 210", "910 S El Camino Real, Ste 210, San Clemente"))
        parcel = c.put(f"/leasing/leases/{made['id']}", json=self._body(propertyAssetId="vcn", space="")).json()
        self.assertEqual((parcel["propertyName"], parcel["region"]), ("28000 Valley Center Rd, Valley Center", "San Diego County"))
        typed = c.put(f"/leasing/leases/{made['id']}", json=self._body(propertyAssetId="", space="Ste 9", propertyName="Typed by hand", region="North")).json()
        self.assertEqual((typed["propertyAssetId"], typed["space"], typed["propertyName"], typed["region"]), ("", "", "Typed by hand", "North"))

    def test_a_tied_lease_reads_the_propertys_address_as_it_is_now(self):
        c = self._client(ACCT)
        made = c.post("/leasing/leases", json=self._body(propertyAssetId="sc", space="Ste 200")).json()
        hidden = self._client(SUPER).post("/leasing/leases", json=self._body(propertyAssetId="vault", space="Upper")).json()
        for pid, street in (("sc", "910 South El Camino Real"), ("vault", "1 Secret Way")):
            prop = self.db.get(models.PropertyAsset, pid)
            prop.payload = {**prop.payload, "address": street, "county": "County of Orange"}
        self.db.commit()
        rows = {l["id"]: l for l in c.get("/leasing/leases").json()}
        self.assertEqual((rows[made["id"]]["propertyName"], rows[made["id"]]["region"]),
                         ("910 South El Camino Real, Ste 200, San Clemente", "County of Orange"))      # corrected in Asset Management: the lease follows
        self.assertEqual(self._row(made["id"]).property_name, "910 S El Camino Real, Ste 200, San Clemente")      # nothing written by a read
        self.assertEqual(rows[hidden["id"]]["propertyName"], "26382 Palisades Dr, Upper, Capistrano Beach")       # a private property's name stays as saved
        self.assertNotIn("Secret", json.dumps(list(rows.values())))
        self.assertEqual(rows["l-sc1"]["propertyName"], "910 SECR - Ste 201A, San Clemente")                      # typed by hand: as typed

    def test_the_live_address_follows_only_inside_the_readers_property_scope(self):
        made = self._client(SUPER).post("/leasing/leases", json=self._body(propertyAssetId="sc", space="Ste 200", entityCode="15000")).json()
        prop = self.db.get(models.PropertyAsset, "sc")
        prop.payload = {**prop.payload, "address": "910 South El Camino Real"}
        self.db.add(models.NexusAccessScope(id="s-pa", email=LIMITED["email"], module_id="property-asset", scope_type="property", scope_id="ind"))
        self.db.commit()
        mine = {l["id"]: l for l in self._client(LIMITED).get("/leasing/leases").json()}
        self.assertEqual(mine[made["id"]]["propertyName"], "910 S El Camino Real, Ste 200, San Clemente")    # outside their scope: as saved
        theirs = {l["id"]: l for l in self._client(SUPER).get("/leasing/leases").json()}
        self.assertEqual(theirs[made["id"]]["propertyName"], "910 South El Camino Real, Ste 200, San Clemente")

    def test_a_new_tenant_in_the_space_keeps_the_property_and_the_suite(self):
        made = self._client(SUPER).post("/leasing/leases", json=self._body(propertyAssetId="vault", space="Upper")).json()
        # Someone who cannot open the private property still replaces the tenant: the space stays tied.
        new = self._client(ACCT).post(f"/leasing/leases/{made['id']}/replace",
                                      json=self._body(propertyAssetId="vault", space="Upper", propertyName=made["propertyName"], tenantName="Next Co")).json()
        self.assertEqual((new["propertyAssetId"], new["space"], new["propertyName"]), ("vault", "Upper", made["propertyName"]))
        self.assertEqual(self._row(made["id"]).status, "ended")
        # A NEW pick on a replacement is still checked like any save.
        other = self._client(SUPER).post("/leasing/leases", json=self._body(propertyAssetId="sc", space="Ste 9")).json()
        self.assertEqual(self._client(ACCT).post(f"/leasing/leases/{other['id']}/replace",
                                                 json=self._body(propertyAssetId="vault", tenantName="Next Co")).status_code, 400)

    def test_a_lease_needs_a_name_or_a_property(self):
        c = self._client(ACCT)
        self.assertEqual(c.post("/leasing/leases", json=self._body()).status_code, 400)
        self.assertEqual(c.post("/leasing/leases", json=self._body(propertyAssetId="vault")).status_code, 400)   # not theirs to pick
        self.assertEqual(c.post("/leasing/leases", json=self._body(propertyAssetId="ind")).json()["propertyName"], "120 Main St, Lake Elsinore")

    def test_someone_who_cannot_open_the_property_keeps_the_name_it_has(self):
        made = self._client(SUPER).post("/leasing/leases", json=self._body(propertyAssetId="vault", space="Upper")).json()
        self.assertEqual(made["propertyName"], "26382 Palisades Dr, Upper, Capistrano Beach")
        out = self._client(ACCT).put(f"/leasing/leases/{made['id']}", json=self._body(propertyAssetId="vault", space="Upper", propertyName=made["propertyName"], notes="rent review")).json()
        self.assertEqual((out["propertyAssetId"], out["propertyName"], out["notes"]), ("vault", made["propertyName"], "rent review"))

    # ── Match Them ──
    def test_ticked_leases_are_tied_one_at_a_time_under_the_saves_checks(self):
        c = self._client(ACCT)
        out = c.post("/leasing/property-ties", json={"ties": [
            {"leaseId": "l-sc1", "propertyId": "sc", "space": "Ste 201A"},
            {"leaseId": "l-sc2", "propertyId": "sc", "space": "Ste 200"},
            {"leaseId": "l-pal", "propertyId": "vault"},            # a property they cannot open
            {"leaseId": "l-tied", "propertyId": "sc"},              # somebody tied it already
            {"leaseId": "nope", "propertyId": "sc"},
            {"leaseId": "l-ctr", "propertyId": "truck"}]}).json()    # not a property
        self.assertEqual(out["tied"], ["l-sc1", "l-sc2"])
        self.assertEqual([s["id"] for s in out["skipped"]], ["l-pal", "l-tied", "nope", "l-ctr"])
        self.assertNotIn("Palisades", json.dumps(out))
        one, two = self._row("l-sc1"), self._row("l-sc2")
        self.assertEqual((one.property_asset_id, one.space, one.property_name, one.region, one.landlord, one.updated_by),
                         ("sc", "Ste 201A", "910 S El Camino Real, Ste 201A, San Clemente", "Orange County", "Greens SC, LLC", ACCT["email"]))
        self.assertEqual(two.landlord, "Sublandlord Inc")                                   # a landlord somebody typed stays
        self.assertEqual((self._row("l-pal").property_asset_id or "", self._row("l-tied").property_asset_id, self._row("l-ctr").property_asset_id or ""), ("", "ctr", ""))
        self.assertEqual(c.get("/leasing/property-fits").json()["untied"], 6)

    def test_tying_needs_the_edit_grant_and_the_leases_entity(self):
        tie = {"ties": [{"leaseId": "l-sc2", "propertyId": "sc"}, {"leaseId": "l-sc1", "propertyId": "sc"}]}
        self.assertEqual(self._client(VIEW).post("/leasing/property-ties", json=tie).status_code, 403)
        out = self._client(LIMITED).post("/leasing/property-ties", json=tie).json()
        self.assertEqual((out["tied"], [s["id"] for s in out["skipped"]]), (["l-sc1"], ["l-sc2"]))      # entity 12000 is not theirs
        self.assertEqual(self._client(ACCT).post("/leasing/property-ties", json={"ties": []}).status_code, 400)

    # ── Check It Now ──
    def test_a_maps_link_is_saved_on_the_property_through_asset_managements_own_save(self):
        ix = PV.index(self.db, ACCT)
        sc = next(p for p in ix["properties"] if p["id"] == "sc")
        self.assertEqual((sc["address"], sc["city"], sc["county"], sc["owner"], sc["mapsChecked"]),
                         ("910 S El Camino Real", "San Clemente", "Orange", "Greens SC, LLC", False))
        self.assertEqual(next(p for p in ix["properties"] if p["id"] == "vcn")["address"], "28000 Valley Center Rd")
        self.assertNotIn("vault", [p["id"] for p in ix["properties"]])
        out = self._client(ACCT).post("/property-assets/sc/map-link", json={"link": MAPS})
        self.assertEqual((out.status_code, out.json()), (200, {"ok": True, "mapsChecked": True}))
        self.db.expire_all()
        prop = self.db.get(models.PropertyAsset, "sc")
        self.assertEqual((prop.payload["mapUrl"], prop.payload["geo"]["source"], prop.payload["address"], prop.updated_by),
                         (MAPS, "link", "910 S El Camino Real", ACCT["email"]))
        logs = self.db.query(models.PropertyActivityLog).filter(models.PropertyActivityLog.property_id == "sc").all()
        self.assertEqual([(l.payload["changes"][0]["field"], l.payload["user"]) for l in logs], [("Google Maps Link", "Acct Test")])
        self.assertTrue(next(p for p in PV.index(self.db, ACCT)["properties"] if p["id"] == "sc")["mapsChecked"])

    def test_the_link_save_keeps_asset_managements_gate(self):
        self.assertEqual(self._client(VIEW).post("/property-assets/sc/map-link", json={"link": MAPS}).status_code, 403)       # a viewer
        self.assertEqual(self._client(ACCT_ONLY).post("/property-assets/sc/map-link", json={"link": MAPS}).status_code, 403)  # no Asset Management
        self.assertEqual(self._client(ACCT).post("/property-assets/vault/map-link", json={"link": MAPS}).status_code, 404)    # not theirs: not there
        self.assertEqual(self._client(ACCT).post("/property-assets/truck/map-link", json={"link": MAPS}).status_code, 404)
        self.assertEqual(self._client(ACCT).post("/property-assets/sc/map-link", json={"link": "  "}).status_code, 400)
        bad = self._client(ACCT).post("/property-assets/sc/map-link", json={"link": "https://example.com/place"})
        self.assertEqual(bad.status_code, 400)
        self.db.expire_all()
        self.assertNotIn("mapUrl", self.db.get(models.PropertyAsset, "sc").payload)


if __name__ == "__main__":
    unittest.main()
