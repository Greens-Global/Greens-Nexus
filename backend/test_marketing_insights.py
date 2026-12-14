"""Marketing > Insights (marketing_insights.py): leads and move-ins from Cubby,
spend from Google Ads, calls from Google Business Profile - each under the
property it belongs to, the range against the one just before it.

Run with: python -m pytest test_marketing_insights.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import database               # noqa: E402
import models                 # noqa: E402
import marketing_insights as mi  # noqa: E402
from gbp_client import GbpError  # noqa: E402


class Report(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        db.add_all([
            models.CubbyFacility(facility_id="f1", name="Greens Storage Murrieta", enabled=True, synced_at="2026-11-30T10:00:00+00:00"),
            models.CubbyFacility(facility_id="f2", name="Greens Storage Fresno", enabled=True, synced_at="2026-11-30T11:00:00+00:00"),
            models.CubbyFacility(facility_id="f3", name="Greens Storage Old", enabled=False),
            # November (the range) and October (the range before).
            models.CubbyLead(id="f1:1", facility_id="f1", status="NEW", created_at="2026-11-03T17:00:00Z", data={"source": "WEBSITE"}),
            models.CubbyLead(id="f1:2", facility_id="f1", status="CONVERTED", created_at="2026-11-20T17:00:00Z", data={"customSource": "Drive By"}),
            models.CubbyLead(id="f1:3", facility_id="f1", status="DUPLICATE", created_at="2026-11-21T17:00:00Z", data={"source": "WEBSITE"}),
            models.CubbyLead(id="f2:1", facility_id="f2", status="NEW", created_at="2026-11-30T23:00:00Z", data={}),
            models.CubbyLead(id="f2:2", facility_id="f2", status="NEW", created_at="2026-10-15T10:00:00Z", data={"source": "WEBSITE"}),
            models.CubbyLead(id="f3:1", facility_id="f3", status="NEW", created_at="2026-11-05T10:00:00Z", data={"source": "WEBSITE"}),
            models.CubbyLead(id="f1:9", facility_id="f1", status="NEW", created_at="2026-12-01T09:00:00Z", data={}),   # 1 AM 12/01 in California
            models.CubbyRental(id="f1:l1", facility_id="f1", move_in_date="2026-11-21"),
            models.CubbyRental(id="f2:l1", facility_id="f2", move_in_date="2026-10-02"),
            models.CubbyRental(id="f2:l2", facility_id="f2", move_in_date="2026-09-30"),
            models.MarketingAdsCampaign(id="c|1", customer_id="c", campaign_id="1", name="Murrieta Search", status="ENABLED", facility_name="Greens Murrieta"),
            models.MarketingAdsDaily(id="c|1|2026-11-03", customer_id="c", campaign_id="1", date="2026-11-03", clicks=10, conversions=1.5, cost=40.25),
            models.MarketingAdsDaily(id="c|1|2026-10-03", customer_id="c", campaign_id="1", date="2026-10-03", clicks=4, conversions=0, cost=10),
            models.MarketingAdsDaily(id="c|2|2026-11-04", customer_id="c", campaign_id="2", date="2026-11-04", clicks=1, conversions=0, cost=5),
            models.MarketingGbpLocation(id="locations/1", title="Greens Storage", facility_name="Greens Fresno"),
            models.MarketingGbpLocation(id="locations/2", title="Not a site", excluded=True),
            models.MarketingGbpDaily(id="locations/1|2026-11-10", location_id="locations/1", date="2026-11-10", call_clicks=3, direction_requests=7, website_clicks=2),
            models.MarketingGbpDaily(id="locations/2|2026-11-10", location_id="locations/2", date="2026-11-10", call_clicks=99),
        ])
        db.commit()
        db.close()

    def setUp(self):
        self.db = database.SessionLocal()

    def tearDown(self):
        self.db.close()

    def run_report(self, facility=""):
        return mi.report(self.db, "2026-11-01", "2026-11-30", facility)

    def test_totals_count_real_sources_only(self):
        r = self.run_report()
        t = r["totals"]
        # Duplicate, disabled site and December lead are out; the last
        # November lead counts by Cubby's created day.
        self.assertEqual((t["leads"], t["moveIns"]), (3, 1))
        self.assertEqual((t["spend"], t["clicks"], t["conversions"]), (45.25, 11, 1.5))
        # The excluded listing's 99 calls never count.
        self.assertEqual((t["calls"], t["directions"], t["websiteClicks"]), (3, 7, 2))
        self.assertEqual((r["prevStart"], r["prevEnd"]), ("2026-10-01", "2026-10-31"))
        p = r["prevTotals"]
        self.assertEqual((p["leads"], p["moveIns"], p["spend"]), (1, 1, 10))

    def test_a_lead_counts_on_its_facility_s_own_day(self):
        # Cubby stamps UTC: 12:30 AM 11/04 UTC is 4:30 PM 11/03 in California.
        import cubby
        self.assertEqual(cubby.local_day("2026-11-04T00:30:00Z", "America/Los_Angeles"), "2026-11-03")
        self.assertEqual(cubby.local_day("2026-11-04T00:30:00Z", ""), "2026-11-03")     # California when Cubby names no zone
        self.assertEqual(cubby.local_day("2026-11-04T00:30:00", "America/Los_Angeles"), "2026-11-04")   # no zone: already local
        self.assertEqual(cubby.local_day("2026-11-04", "Asia/Kolkata"), "2026-11-04")
        self.db.add(models.CubbyLead(id="f1:evening", facility_id="f1", status="NEW", created_at="2026-12-01T00:30:00Z", data={}))
        self.db.commit()
        try:
            days = {d["date"]: d["leads"] for d in self.run_report()["days"]}
            self.assertEqual(days["2026-11-30"], 2)
        finally:
            self.db.query(models.CubbyLead).filter(models.CubbyLead.id == "f1:evening").delete()
            self.db.commit()

    def test_any_other_range_compares_with_as_many_days_before(self):
        r = mi.report(self.db, "2026-11-03", "2026-11-12")
        self.assertEqual((r["prevStart"], r["prevEnd"]), ("2026-10-24", "2026-11-02"))

    def test_days_cover_the_whole_range(self):
        days = self.run_report()["days"]
        self.assertEqual(len(days), 30)
        self.assertEqual(days[2], {**days[2], "date": "2026-11-03", "leads": 1, "spend": 40.25})
        self.assertEqual(days[29]["leads"], 1)

    def test_one_property(self):
        r = self.run_report("Greens Murrieta")
        self.assertEqual((r["totals"]["leads"], r["totals"]["moveIns"], r["totals"]["spend"], r["totals"]["calls"]), (2, 1, 40.25, 0))
        self.assertEqual([s["source"] for s in r["sources"]], ["Drive By", "Website"])
        # The property list never narrows: Compare reads every property.
        names = {p["name"] for p in r["properties"]}
        self.assertEqual(names, {"Greens Murrieta", "Greens Fresno", "Unassigned"})

    def test_sources_name_a_lead_with_none(self):
        got = {s["source"]: s["leads"] for s in self.run_report()["sources"]}
        self.assertEqual(got, {"Website": 1, "Drive By": 1, "No Source": 1})

    def test_status_says_what_is_connected(self):
        st = self.run_report()["status"]
        self.assertEqual((st["cubby"], st["ads"], st["gbp"], st["cubbySyncedAt"]), (True, True, True, "2026-11-30T11:00:00+00:00"))

    def test_summary_for_the_analyst(self):
        from datetime import date, datetime, timezone
        s = mi.summary(self.db, today=date(2026, 11, 5), now=datetime(2026, 12, 3, 12, tzinfo=timezone.utc))
        # 11/01-11/05 against 10/01-10/05: one lead now, none then.
        self.assertEqual((s["leads"], s["prevFrom"], s["prevTo"]), ({"current": 1, "previous": 0}, "2026-10-01", "2026-10-05"))
        self.assertEqual(s["moveIns"], {"current": 0, "previous": 1})
        self.assertEqual(s["spend"], {"current": 45.25, "previous": 10})
        # The last 90 days, by property; Unassigned and properties with no lead are left out.
        self.assertEqual({p["name"]: (p["leads"], p["moveIns"]) for p in s["propertyRows"]},
                         {"Greens Murrieta": (1, 0), "Greens Fresno": (1, 2)})
        # Still New after 3 full days at noon 12/03: 11/03 and 10/15 - not 11/30 11 PM (2 days),
        # not 12/01, not the disabled site.
        self.assertEqual(s["staleNew"], {"count": 2, "oldestDays": 49, "days": 3})

    def test_summary_waits_for_cubby(self):
        db = database.SessionLocal()
        try:
            db.query(models.CubbyFacility).update({"enabled": False})
            self.assertEqual(mi.summary(db), {"connected": False})
        finally:
            db.rollback()
            db.close()

    def test_bad_ranges_are_refused(self):
        for a, b in (("2026-11-30", "2026-11-01"), ("nope", "2026-11-01"), ("2023-01-01", "2026-11-01")):
            with self.assertRaises(GbpError):
                mi.report(self.db, a, b)


if __name__ == "__main__":
    unittest.main()
