"""
Marketing location groups (Neil, 12/04/2026) - marketing_reach.py.

"Someone that has access to marketing and ops as an editor should be able to
see all the storage locations, but should not see the non-storage
locations" - and "it cannot be that Amy can respond to reviews for Darshana
or Kadakia."

  - no group set up: everyone sees every place, as before;
  - a group opens its places to the departments it names (case-blind);
    a listing in no group is then an Administrator's alone;
  - Administrators always see every place;
  - reviews, listings, replies, posts, Ads campaigns, budgets, Insights and
    the low-star bell all stay inside the person's places;
  - a picked group or property only narrows, never widens;
  - only an Administrator saves the groups.

Run with: python -m pytest test_marketing_reach.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import HTTPException  # noqa: E402

import database           # noqa: E402
import models             # noqa: E402
import gbp                # noqa: E402
import google_ads         # noqa: E402
import marketing_insights  # noqa: E402
import marketing_reach    # noqa: E402
from routers import marketing_gbp, marketing_groups  # noqa: E402

ADMIN = {"email": "admin@greensglobal.com", "level": 4}
AMY = {"email": "amy@greensglobal.com", "level": 2}        # Operations - storage
MEDI = {"email": "medi@greensglobal.com", "level": 2}      # Medical Office
NOBODY = {"email": "nodept@greensglobal.com", "level": 2}  # no department

STORAGE_LOC, MEDICAL_LOC = "locations/1", "locations/2"


class Reach(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.MarketingLocationGroup, models.MarketingGbpLocation, models.MarketingReview,
                  models.MarketingAdsCampaign, models.MarketingAdsDaily, models.MarketingAdBudget,
                  models.NexusEmployee, models.NexusNotification, models.CubbyFacility):
            self.db.query(m).delete()
        self.db.add_all([
            models.NexusEmployee(id="e1", work_email=AMY["email"], first_name="Amy", department="Operations"),
            models.NexusEmployee(id="e2", work_email=MEDI["email"], first_name="Medi", department="Medical Office"),
            models.NexusEmployee(id="e3", work_email=NOBODY["email"], first_name="No", department=""),
            models.MarketingGbpLocation(id=STORAGE_LOC, title="Greens Storage Murrieta", facility_name="Greens Murrieta"),
            models.MarketingGbpLocation(id=MEDICAL_LOC, title="Kadakia Medical", facility_name=""),
            models.MarketingReview(id="rv1", external_id="x1", location_id=STORAGE_LOC, rating=5, text="Great",
                                   reviewed_at="2026-12-01T10:00:00Z"),
            models.MarketingReview(id="rv2", external_id="x2", location_id=MEDICAL_LOC, rating=1, text="Bad",
                                   reviewed_at="2026-12-02T10:00:00Z"),
            models.MarketingAdsCampaign(id="9|1", customer_id="9", campaign_id="1", name="Murrieta Brand",
                                        status="ENABLED", facility_name="Greens Murrieta"),
            models.MarketingAdsCampaign(id="9|2", customer_id="9", campaign_id="2", name="Clinic",
                                        status="ENABLED", facility_name="Kadakia Medical"),
            models.MarketingAdsDaily(id="9|1|d", customer_id="9", campaign_id="1", date="2026-12-01",
                                     impressions=100, clicks=10, conversions=1, cost=50),
            models.MarketingAdsDaily(id="9|2|d", customer_id="9", campaign_id="2", date="2026-12-01",
                                     impressions=40, clicks=4, conversions=2, cost=20),
            models.MarketingAdBudget(facility_name="Greens Murrieta", monthly_budget=900),
            models.MarketingAdBudget(facility_name="Kadakia Medical", monthly_budget=300),
        ])
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _groups(self):
        self.db.add_all([
            models.MarketingLocationGroup(id="g-storage", name="Storage", places=["Greens Murrieta"],
                                          departments=["operations", "Marketing"], sort_order=0),
            models.MarketingLocationGroup(id="g-medical", name="Medical", places=["Kadakia Medical"],
                                          departments=["Medical Office"], sort_order=1),
        ])
        self.db.commit()

    # ── The rule ──────────────────────────────────────────────────────────

    def test_no_groups_means_everyone_sees_everything(self):
        self.assertIsNone(marketing_reach.reach(AMY, self.db))
        self.assertIsNone(marketing_reach.reach(NOBODY, self.db))

    def test_a_group_opens_its_places_to_its_departments_case_blind(self):
        self._groups()
        self.assertEqual(marketing_reach.reach(AMY, self.db), {"Greens Murrieta"})
        self.assertEqual(marketing_reach.reach(MEDI, self.db), {"Kadakia Medical"})
        self.assertEqual(marketing_reach.reach(NOBODY, self.db), set())
        self.assertIsNone(marketing_reach.reach(ADMIN, self.db))

    def test_a_picked_group_or_property_only_narrows(self):
        self._groups()
        amy = marketing_reach.reach(AMY, self.db)
        self.assertEqual(marketing_reach.narrow(amy, self.db, "", "g-medical"), set())
        self.assertEqual(marketing_reach.narrow(amy, self.db, "Kadakia Medical"), set())
        self.assertEqual(marketing_reach.narrow(amy, self.db, "", "g-storage"), {"Greens Murrieta"})
        self.assertEqual(marketing_reach.narrow(None, self.db, "", "g-medical"), {"Kadakia Medical"})

    def test_choices_hold_properties_and_unmapped_listings(self):
        self.assertIn("Kadakia Medical", marketing_reach.choices(self.db))
        self.assertIn("Greens Murrieta", marketing_reach.choices(self.db))

    # ── Reviews and listings ───────────────────────────────────────────────

    def test_reviews_and_listings_stay_inside_the_group(self):
        self._groups()
        r = marketing_gbp.Reach(AMY, self.db)
        reviews = gbp.list_reviews(self.db, hide=r.hidden)
        self.assertEqual([x["id"] for x in reviews["reviews"]], ["rv1"])
        self.assertEqual(reviews["counts"]["all"], 1)
        self.assertEqual([x["id"] for x in gbp.list_locations(self.db, hide=r.hidden)], [STORAGE_LOC])
        self.assertEqual([x["id"] for x in gbp.review_feed(self.db, hide=r.hidden)["reviews"]], [])  # not connected
        with self.assertRaises(HTTPException) as e:
            r.loc("2")
        self.assertEqual(e.exception.status_code, 404)
        self.assertEqual(r.loc("1"), STORAGE_LOC)

    def test_amy_cannot_reply_to_a_medical_review(self):
        self._groups()
        places = marketing_reach.reach(AMY, self.db)
        with self.assertRaises(HTTPException) as e:
            marketing_reach.assert_review(self.db, places, "rv2")
        self.assertEqual(e.exception.status_code, 404)
        marketing_reach.assert_review(self.db, places, "rv1")   # her own is fine

    def test_the_filter_bar_group_narrows_reviews(self):
        self._groups()
        r = marketing_gbp.Reach(ADMIN, self.db)
        got = gbp.list_reviews(self.db, hide=r.hidden, only=r.only("", "g-medical"))
        self.assertEqual([x["id"] for x in got["reviews"]], ["rv2"])

    def test_the_low_star_bell_reaches_only_people_who_see_the_place(self):
        self._groups()
        people = [AMY["email"], MEDI["email"]]
        self.assertEqual(marketing_reach.people_reaching(self.db, people, "Kadakia Medical"), [MEDI["email"]])

    # ── Google Ads and Insights ───────────────────────────────────────────

    def test_ads_report_budgets_and_campaigns_stay_inside_the_group(self):
        self._groups()
        places = marketing_reach.reach(AMY, self.db)
        rep = google_ads.report(self.db, "2026-12-01", "2026-12-01", places=places)
        self.assertEqual([c["name"] for c in rep["campaigns"]], ["Murrieta Brand"])
        self.assertEqual([g["location"] for g in rep["geoRows"]], ["Greens Murrieta"])
        self.assertEqual(rep["rows"][-1]["spend"], 50)
        self.assertEqual(google_ads.get_budgets(self.db, places), {"Greens Murrieta": 900})
        with self.assertRaises(google_ads.GbpError):
            google_ads.set_budgets(self.db, {"Kadakia Medical": 1}, AMY["email"], places)
        with self.assertRaises(google_ads.GbpError):
            google_ads.map_campaigns(self.db, [{"id": "9|1", "facility": "Kadakia Medical"}], AMY["email"], places)
        everyone = google_ads.report(self.db, "2026-12-01", "2026-12-01")
        self.assertEqual(everyone["rows"][-1]["spend"], 70)

    def test_insights_count_only_the_groups_places(self):
        self._groups()
        places = marketing_reach.reach(AMY, self.db)
        got = marketing_insights.report(self.db, "2026-12-01", "2026-12-01", places=places)
        self.assertEqual(got["totals"]["spend"], 50)
        self.assertEqual([p["name"] for p in got["properties"]], ["Greens Murrieta"])

    # ── Saving the groups ─────────────────────────────────────────────────

    def test_only_an_administrator_saves_the_groups_and_names_are_required(self):
        from auth import require_administrator
        deps = {(m, r.path): [d.call for d in r.dependant.dependencies]
                for r in marketing_groups.router.routes for m in r.methods}
        self.assertIn(require_administrator, deps[("PUT", "/marketing/groups")])
        self.assertIn(require_administrator, deps[("GET", "/marketing/groups")])
        body = marketing_groups.GroupsIn(groups=[marketing_groups.GroupIn(name="Storage", places=["Greens Murrieta", "Greens Murrieta"],
                                                                          departments=["Operations"])])
        out = marketing_groups.save_groups(body, ADMIN, self.db)
        self.assertEqual(out["groups"][0]["places"], ["Greens Murrieta"])
        with self.assertRaises(HTTPException):
            marketing_groups.save_groups(marketing_groups.GroupsIn(groups=[marketing_groups.GroupIn(name=" ")]), ADMIN, self.db)
        mine = marketing_groups.mine(AMY, self.db)
        self.assertTrue(mine["limited"])
        self.assertEqual(mine["places"], ["Greens Murrieta"])
        self.assertEqual([g["name"] for g in mine["groups"]], ["Storage"])


if __name__ == "__main__":
    unittest.main()
