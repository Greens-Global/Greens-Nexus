"""Marketing > Leads (marketing_leads.py): Cubby's leads read-only, each view's
rows and counts, and a lead's name only where Operations' tenant-details rule
allows it.

Run with: python -m pytest test_marketing_leads.py
"""
import os
import tempfile
import unittest
from datetime import date

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import database               # noqa: E402
import models                 # noqa: E402
import marketing_leads as ml  # noqa: E402

TODAY = date(2026, 12, 3)
ADMIN = {"email": "admin@greensglobal.com", "level": 4}
STAFF = {"email": "staff@greensglobal.com", "level": 2}
MURRIETA_ONLY = {"email": "area@greensglobal.com", "level": 2}


class Leads(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        lead = lambda fid, n, status, created, **d: models.CubbyLead(   # noqa: E731
            id=f"{fid}:{n}", facility_id=fid, lead_id=n, customer_id=f"c{n}", status=status, created_at=created, data=d)
        db.add_all([
            models.CubbyFacility(facility_id="f1", name="Greens Storage Murrieta", enabled=True, synced_at="2026-12-03T10:00:00+00:00"),
            models.CubbyFacility(facility_id="f2", name="Greens Storage Fresno", enabled=True),
            models.CubbyFacility(facility_id="f3", name="Greens Storage Old", enabled=False),
            lead("f1", "1", "NEW", "2026-12-02T10:00:00Z", source="WEBSITE", targetMoveInDate="2026-12-10",
                 origin="WEBSITE_CHECKOUT"),
            lead("f1", "2", "IN_PROGRESS_HOT", "2026-11-01T10:00:00Z", customSource="Drive By", origin="Manager"),
            lead("f1", "3", "CONVERTED", "2026-11-15T10:00:00Z", source="CALL"),
            lead("f1", "9", "CONVERTED", "2026-12-02T18:00:00Z", source="CALL", targetMoveInDate="2026-12-04"),
            models.CubbyRental(id="f1:L1", facility_id="f1", lease_id="L1", customer_id="c9", move_in_date="2026-12-05"),
            lead("f1", "10", "CONVERTED", "2026-11-10T18:00:00Z", source="WEBSITE"),
            models.CubbyRental(id="f1:L10", facility_id="f1", lease_id="L10", customer_id="c10", move_in_date="2026-11-12"),
            lead("f1", "11", "CONVERTED", "2026-10-01T18:00:00Z", source="CALL"),
            models.CubbyRental(id="f1:L11", facility_id="f1", lease_id="L11", customer_id="c11",
                               move_in_date="2026-10-05", move_out_date="2026-11-30"),
            models.CubbyRental(id="f1:L0", facility_id="f1", lease_id="L0", customer_id="c9", move_in_date="2025-01-01"),
            lead("f1", "4", "CONVERTED", "2026-06-01T10:00:00Z"),        # older than 90 days
            lead("f1", "5", "DUPLICATE", "2026-12-01T10:00:00Z"),
            lead("f2", "6", "RESERVATION", "2026-11-30T10:00:00Z"),
            lead("f2", "7", "UNQUALIFIED", "2026-11-20T10:00:00Z"),
            lead("f3", "8", "NEW", "2026-12-01T10:00:00Z"),
            models.CubbyCustomer(id="f1:c1", facility_id="f1", customer_id="c1", name="Ana Ruiz"),
            models.CubbyCustomer(id="f1:c2", facility_id="f1", customer_id="c2", name="Bo Lee"),
            models.CubbyCustomer(id="f2:c6", facility_id="f2", customer_id="c6", name="Cy Day"),
            models.OpsAccessRule(id="r1", subject_type="person", subject_id=MURRIETA_ONLY["email"],
                                 facility_ids=["f1"], tenant_details=True),
        ])
        db.commit()
        db.close()

    def setUp(self):
        self.db = database.SessionLocal()

    def tearDown(self):
        self.db.close()

    def run_view(self, user=ADMIN, view="open", facility="", source="", came=""):
        return ml.listing(self.db, user, facility, view, today=TODAY, source=source, came=came)

    def test_open_view_newest_first_with_counts(self):
        r = self.run_view()
        self.assertEqual([x["id"] for x in r["rows"]], ["f1:1", "f2:6", "f1:2"])
        self.assertEqual([x["statusLabel"] for x in r["rows"]], ["New", "Reserved", "Hot"])
        self.assertEqual(r["rows"][2]["source"], "Drive By")
        self.assertEqual(r["rows"][0]["source"], "Website")
        self.assertEqual(r["rows"][0]["targetMoveIn"], "2026-12-10")
        c = r["counts"]
        # Duplicate and the disabled site never count; closed ones only within 90 days.
        self.assertEqual((c["open"], c["NEW"], c["IN_PROGRESS_HOT"], c["RESERVATION"]), (3, 1, 1, 1))
        self.assertEqual((c["rented"], c["moved_in"], c["moved_out"], c["unqualified"]), (2, 1, 1, 1))
        self.assertEqual(c["waiting"], 1)   # the Hot lead from 11/01

    def test_closed_views_cover_the_last_90_days(self):
        self.assertEqual([x["id"] for x in self.run_view(view="rented")["rows"]], ["f1:9", "f1:3"])
        self.assertEqual([x["statusLabel"] for x in self.run_view(view="unqualified")["rows"]], ["Unqualified"])
        # The old tab keys still land.
        self.assertEqual(self.run_view(view="converted")["view"], "rented")
        self.assertEqual(self.run_view(view="lost")["view"], "unqualified")

    def test_one_property(self):
        r = self.run_view(facility="Greens Fresno")
        self.assertEqual([x["id"] for x in r["rows"]], ["f2:6"])
        self.assertEqual(r["counts"]["open"], 1)

    def test_an_administrator_sees_names_and_the_cubby_link(self):
        row = self.run_view()["rows"][0]
        self.assertEqual((row["name"], row["customerId"]), ("Ana Ruiz", "c1"))
        self.assertTrue(row["cubbyUrl"].endswith("/tenants/c1"))

    def test_no_rule_means_no_names(self):
        r = self.run_view(user=STAFF)
        self.assertFalse(r["names"])
        self.assertTrue(all(x["name"] == "" and x["customerId"] == "" and x["cubbyUrl"] == "" for x in r["rows"]))
        self.assertEqual(len(r["rows"]), 3)   # the leads themselves are still listed

    def test_a_rule_names_only_its_own_facilities(self):
        rows = {x["id"]: x for x in self.run_view(user=MURRIETA_ONLY)["rows"]}
        self.assertEqual(rows["f1:1"]["name"], "Ana Ruiz")
        self.assertEqual((rows["f2:6"]["name"], rows["f2:6"]["customerId"]), ("", ""))

    def test_a_converted_lead_is_rented_moved_in_or_moved_out_by_its_rental(self):
        rows = {x["id"]: x for x in self.run_view(view="rented")["rows"]}
        self.assertEqual(rows["f1:9"]["statusLabel"], "Rented")
        # The rental that started after the lead, never an older tenancy of the same person.
        self.assertEqual(rows["f1:9"]["moveIn"], "2026-12-05")
        self.assertEqual(rows["f1:3"]["moveIn"], "")   # Cubby has no rental for it yet
        moved = self.run_view(view="moved_in")["rows"]
        self.assertEqual([(x["id"], x["statusLabel"], x["moveIn"]) for x in moved], [("f1:10", "Moved In", "2026-11-12")])
        out = self.run_view(view="moved_out")["rows"]
        self.assertEqual([(x["id"], x["statusLabel"], x["moveOut"]) for x in out], [("f1:11", "Moved Out", "2026-11-30")])

    def test_the_source_filter_narrows_rows_and_counts(self):
        r = self.run_view()
        self.assertEqual(r["sources"], [{"name": "Drive By", "count": 1}, {"name": "No Source", "count": 1},
                                        {"name": "Website", "count": 1}])
        web = self.run_view(source="website")
        self.assertEqual([x["id"] for x in web["rows"]], ["f1:1"])
        self.assertEqual(web["counts"]["open"], 1)
        self.assertEqual(len(web["sources"]), 3)   # the choices stay whole while one is picked
        self.assertEqual([x["id"] for x in self.run_view(source="No Source")["rows"]], ["f2:6"])
        calls = self.run_view(view="rented", source="Call")
        self.assertEqual((len(calls["rows"]), calls["counts"]["rented"], calls["counts"]["moved_out"]), (2, 2, 1))

    def test_how_it_came_in_website_or_staff(self):
        r = self.run_view()
        self.assertEqual({x["id"]: x["came"] for x in r["rows"]}, {"f1:1": "website", "f1:2": "staff", "f2:6": "staff"})
        self.assertEqual(r["cameCounts"], {"website": 1, "ad": 0, "staff": 2})
        web = self.run_view(came="website")
        self.assertEqual(([x["id"] for x in web["rows"]], web["counts"]["open"]), (["f1:1"], 1))
        self.assertEqual(web["cameCounts"], {"website": 1, "ad": 0, "staff": 2})   # the choices stay whole
        self.assertEqual([x["id"] for x in self.run_view(came="staff", source="Drive By")["rows"]], ["f1:2"])
        self.assertEqual(len(self.run_view(came="nope")["rows"]), 3)   # an unknown choice is every way

    def test_a_lead_a_google_ad_led_to(self):
        import json
        self.db.add(models.NexusSetting(key="cubby_marketing.facts", value=json.dumps({
            "syncedAt": "2026-12-03T00:00:00+00:00", "adLeads": ["1", "9"],
            "calls": {"Greens Murrieta": {"2026-12-01": [10, 3, 1], "2026-10-01": [5, 5, 5]}},
            "reviewTexts": {"Greens Murrieta": {"2026-12-02": 4}, "Greens Fresno": {"2026-12-02": 2}}})))
        self.db.commit()
        try:
            r = self.run_view()
            rows = {x["id"]: x for x in r["rows"]}
            self.assertTrue(rows["f1:1"]["fromAd"])
            self.assertFalse(rows["f1:2"]["fromAd"])
            self.assertEqual(r["cameCounts"]["ad"], 1)
            self.assertEqual([x["id"] for x in self.run_view(came="ad")["rows"]], ["f1:1"])
            f = ml.facts(self.db, ADMIN, "Greens Murrieta", "", "2026-11-01", "2026-12-31")
            self.assertEqual((f["adLeads"], f["adRentals"]), (2, 1))   # f1:1 open, f1:9 rented
            self.assertEqual(f["total"], {"calls": 10, "missed": 3, "missedOpen": 1, "reviewTexts": 4})
            everywhere = ml.facts(self.db, ADMIN, "", "", "2026-11-01", "2026-12-31")
            self.assertEqual(everywhere["total"]["reviewTexts"], 6)
            self.assertEqual([p["place"] for p in everywhere["places"]], ["Greens Fresno", "Greens Murrieta"])
        finally:
            self.db.query(models.NexusSetting).filter(models.NexusSetting.key == "cubby_marketing.facts").delete()
            self.db.commit()

    def test_an_unknown_view_is_open(self):
        self.assertEqual(self.run_view(view="nope")["view"], "open")


if __name__ == "__main__":
    unittest.main()
