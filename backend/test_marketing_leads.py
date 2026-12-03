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
            lead("f1", "1", "NEW", "2026-12-02T10:00:00Z", source="WEBSITE", targetMoveInDate="2026-12-10"),
            lead("f1", "2", "IN_PROGRESS_HOT", "2026-11-01T10:00:00Z", customSource="Drive By"),
            lead("f1", "3", "CONVERTED", "2026-11-15T10:00:00Z"),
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

    def run_view(self, user=ADMIN, view="open", facility=""):
        return ml.listing(self.db, user, facility, view, today=TODAY)

    def test_open_view_newest_first_with_counts(self):
        r = self.run_view()
        self.assertEqual([x["id"] for x in r["rows"]], ["f1:1", "f2:6", "f1:2"])
        self.assertEqual([x["statusLabel"] for x in r["rows"]], ["New", "Reserved", "Hot"])
        self.assertEqual(r["rows"][2]["source"], "Drive By")
        self.assertEqual(r["rows"][0]["source"], "Website")
        self.assertEqual(r["rows"][0]["targetMoveIn"], "2026-12-10")
        c = r["counts"]
        # Duplicate and the disabled site never count; closed ones only within 90 days.
        self.assertEqual((c["open"], c["NEW"], c["IN_PROGRESS_HOT"], c["RESERVATION"], c["converted"], c["lost"]), (3, 1, 1, 1, 1, 1))
        self.assertEqual(c["waiting"], 1)   # the Hot lead from 11/01

    def test_closed_views_cover_the_last_90_days(self):
        self.assertEqual([x["id"] for x in self.run_view(view="converted")["rows"]], ["f1:3"])
        self.assertEqual([x["statusLabel"] for x in self.run_view(view="lost")["rows"]], ["Unqualified"])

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

    def test_an_unknown_view_is_open(self):
        self.assertEqual(self.run_view(view="nope")["view"], "open")


if __name__ == "__main__":
    unittest.main()
