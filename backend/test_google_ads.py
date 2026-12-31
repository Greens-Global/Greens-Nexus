"""
Google Ads in Nexus (Marketing, plan Phase 3) - google_ads.py. Read-only.

Google is faked with rows in the shape the Google Ads REST API documents
(searchStream / GAQL), so this runs with no network and before Google grants
the developer token Basic access:
  - the OAuth state is Ads-only, sealed and expiring;
  - connecting keeps the refresh token encrypted and finds the Ads accounts
    through the manager account (cancelled and manager accounts skipped);
  - a new account backfills about 14 months, later syncs re-read 90 days of
    campaign rows (30 of keywords) and replace each window whole;
  - Check Against Google lays Google's live totals beside Nexus's, names
    each campaign that differs and lists what counts as a conversion;
  - the report scopes by facility through the campaign mapping, keeps every
    facility in geoRows, and paces this month's spend;
  - a Cloud project still on Test access is reported plainly, never as a crash;
  - budgets persist and are validated.

Run with: python -m unittest test_google_ads
"""
import json
import os
import tempfile
import unittest
from datetime import timedelta
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import httpx              # noqa: E402

import database           # noqa: E402
import gbp                # noqa: E402
import gbp_client         # noqa: E402
import google_ads         # noqa: E402
import google_ads_client as gac  # noqa: E402
import models             # noqa: E402
import secret_box         # noqa: E402
from gbp_client import GbpError  # noqa: E402
from routers import marketing_ads  # noqa: E402

ADMIN = "admin@greensglobal.com"
MANAGER, ACCT, DIRECT = "900", "100", "300"
TODAY = google_ads._today()   # California, the day Google Ads files spend under
MONTH0 = TODAY.replace(day=1)
LAST_MONTH_DAY = MONTH0 - timedelta(days=3)


def _camp(cid, name, status="ENABLED", serving="SERVING", channel="SEARCH", budget=50_000_000):
    return {"campaign": {"id": cid, "name": name, "status": status, "servingStatus": serving,
                         "advertisingChannelType": channel}, "campaignBudget": {"amountMicros": str(budget)}}


def _day(cid, d, clicks, cost, impressions=1000, conversions=2.0):
    return {"campaign": {"id": cid}, "segments": {"date": d.isoformat()},
            "metrics": {"impressions": str(impressions), "clicks": str(clicks), "conversions": conversions,
                        "costMicros": str(int(cost * 1_000_000))}}


def _kw(cid, crit, text, d, clicks, cost):
    return {"campaign": {"id": cid}, "adGroupCriterion": {"criterionId": crit, "keyword": {"text": text, "matchType": "PHRASE"}},
            "segments": {"date": d.isoformat()},
            "metrics": {"impressions": "100", "clicks": str(clicks), "conversions": 1, "costMicros": str(int(cost * 1e6))}}


class _Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.MarketingIntegrationToken, models.MarketingAdsAccount, models.MarketingAdsCampaign,
                  models.MarketingAdsDaily, models.MarketingAdsKeyword, models.MarketingAdBudget):
            self.db.query(m).delete()
        self.db.commit()
        self.campaign_rows = {ACCT: [_camp("1", "Valley Center - Brand"), _camp("2", "Escondido - Local", status="PAUSED"),
                                     _camp("3", "Spring Sale", serving="ENDED")],
                              DIRECT: [_camp("7", "Temecula - Search")]}
        self.day_rows = {ACCT: [_day("1", TODAY, 10, 25.0), _day("2", TODAY, 4, 8.0), _day("1", LAST_MONTH_DAY, 6, 12.0)],
                         DIRECT: [_day("7", TODAY, 3, 5.0)]}
        self.kw_rows = {ACCT: [_kw("1", "11", "storage near me", TODAY, 5, 10.0), _kw("1", "11", "storage near me", TODAY, 2, 3.0),
                               _kw("2", "12", "Storage Near Me", TODAY, 1, 1.0)], DIRECT: []}
        self.windows, self.refuse = [], ""

        def campaigns(tok, cid, login=""):
            if self.refuse:
                raise GbpError(self.refuse, 403)
            return [dict(r) for r in self.campaign_rows.get(cid, [])]

        def campaign_days(tok, cid, start, end, login=""):
            self.windows.append((cid, start, end, login))
            # Only the days asked for, as Google answers: a row outside the
            # window is never re-read (it broke this on the 29th to the 31st,
            # when the "last month" day falls outside the 30 day refresh).
            return [r for r in self.day_rows.get(cid, []) if start <= r["segments"]["date"] <= end]

        fakes_gbp = {
            "exchange_code": lambda code, redirect="": {"refresh_token": "refresh-ads", "access_token": "acc", "scope": gac.SCOPES},
            "access_token": lambda refresh: "acc",
            "account_email": lambda tok: "nexus@kadakia.com",
        }
        fakes_ads = {
            "accessible_customers": lambda tok: [MANAGER, DIRECT],
            "customer_info": lambda tok, cid: ({"id": MANAGER, "descriptiveName": "Greens Global MCC", "manager": True}
                                               if cid == MANAGER else
                                               {"id": DIRECT, "descriptiveName": "Temecula Ads", "manager": False, "currencyCode": "USD"}),
            "client_accounts": lambda tok, m: [
                {"id": ACCT, "descriptiveName": "Greens Storage", "manager": False, "status": "ENABLED", "currencyCode": "USD", "level": 1},
                {"id": "101", "descriptiveName": "Old", "manager": False, "status": "CANCELED", "level": 1},
                {"id": "902", "descriptiveName": "Sub MCC", "manager": True, "status": "ENABLED", "level": 1}],
            "campaigns": campaigns,
            "campaign_days": campaign_days,
            "keyword_days": lambda tok, cid, s, e, login="": list(self.kw_rows.get(cid, [])),
        }
        for mod, fakes in ((gbp_client, fakes_gbp), (gac, fakes_ads)):
            for name, fn in fakes.items():
                p = mock.patch.object(mod, name, fn)
                p.start()
                self.addCleanup(p.stop)

    def tearDown(self):
        self.db.close()

    def connect(self):
        return google_ads.connect(self.db, "code", ADMIN)

    def map(self, **by_campaign):
        google_ads.map_campaigns(self.db, [{"id": k, "facility": v} for k, v in by_campaign.items()], ADMIN)


class ScopeTests(_Case):
    def test_an_unchecked_permission_is_refused_at_connect(self):
        with mock.patch.object(gbp_client, "exchange_code",
                               lambda code, redirect="": {"refresh_token": "bad", "access_token": "a", "scope": "openid email"}):
            with self.assertRaises(GbpError) as cm:
                self.connect()
        self.assertEqual(str(cm.exception), gbp_client.SCOPE_MISSING)
        self.assertFalse(google_ads.status(self.db)["connected"])

    def test_a_scope_refusal_asks_for_a_reconnect(self):
        r = httpx.Response(403, json={"error": {"message": "Request had insufficient authentication scopes."}})
        self.assertEqual(str(gac._error(r)), gbp_client.SCOPE_MISSING)
        self.connect()
        conn = google_ads.get_connection(self.db)
        for err in (gbp_client.SCOPE_MISSING, "Google Ads said: Request had insufficient authentication scopes."):
            conn.last_error = err
            self.db.commit()
            self.assertTrue(google_ads.status(self.db)["needsReconnect"])


class PropertyTests(_Case):
    def setUp(self):
        super().setUp()
        for m in (models.CubbyFacility, models.MarketingGbpLocation, models.MarketingAdBudget):
            self.db.query(m).delete()
        self.db.commit()

    def test_the_cubby_sites_then_any_name_still_in_use(self):
        self.assertEqual(google_ads.properties(self.db), [])        # Cubby has not synced
        for i, (name, on) in enumerate((("Greens Storage Murrieta", True), ("Greens Storage Valley Center", True),
                                        ("Greens Storage Old", False), ("Greens Storage", True))):
            self.db.add(models.CubbyFacility(facility_id=f"f{i}", name=name, enabled=on))
        self.db.add(models.MarketingAdBudget(facility_name="Greens Georgetown", monthly_budget=50))
        self.db.add(models.MarketingAdBudget(facility_name="Greens Nowhere", monthly_budget=0))
        self.db.add(models.MarketingGbpLocation(id="locations/1", title="x", facility_name="Greens Murrieta"))
        self.db.commit()
        self.assertEqual(google_ads.properties(self.db), ["Greens Murrieta", "Greens Valley Center", "Greens Georgetown"])


class StateTests(_Case):
    def test_ads_state_round_trips_and_a_business_profile_state_is_refused(self):
        self.assertEqual(google_ads.consume_state(google_ads.issue_state("Admin@GreensGlobal.com")), ADMIN)
        self.assertEqual(google_ads.consume_state(gbp.issue_state(ADMIN)), "")
        self.assertEqual(google_ads.consume_state("junk"), "")


class ConnectTests(_Case):
    def test_connect_keeps_the_token_sealed_and_finds_the_accounts_through_the_manager(self):
        out = self.connect()
        self.assertEqual(out["accounts"], 2)
        conn = google_ads.get_connection(self.db)
        self.assertNotIn("refresh-ads", conn.refresh_token_enc)
        self.assertEqual(secret_box.decrypt(conn.refresh_token_enc), "refresh-ads")
        self.assertEqual(conn.account_label, "Greens Global MCC")
        accts = {a.id: a for a in self.db.query(models.MarketingAdsAccount).all()}
        self.assertEqual(set(accts), {ACCT, DIRECT})              # cancelled + manager skipped
        self.assertEqual(accts[ACCT].manager_id, MANAGER)
        self.assertEqual(accts[DIRECT].manager_id, "")
        # Reports for a managed account go through the manager.
        self.assertIn((ACCT, (TODAY - timedelta(days=google_ads.FIRST_DAYS)).isoformat(), TODAY.isoformat(), MANAGER),
                      self.windows)
        st = google_ads.status(self.db)
        self.assertTrue(st["connected"])
        self.assertEqual(st["campaignCount"], 4)
        self.assertEqual(st["unmappedCount"], 4)

    def test_later_syncs_reread_the_window_and_replace_it(self):
        self.connect()
        self.day_rows[ACCT] = [_day("1", LAST_MONTH_DAY, 6, 12.0)]   # today's rows gone at Google
        google_ads.sync(self.db, force=True)
        self.assertEqual(self.windows[-2][1], (TODAY - timedelta(days=google_ads.REFRESH_DAYS)).isoformat())
        ids = {r.id for r in self.db.query(models.MarketingAdsDaily).filter_by(customer_id=ACCT)}
        self.assertEqual(ids, {f"{ACCT}|1|{LAST_MONTH_DAY.isoformat()}"})

    def test_sync_now_right_after_a_sync_is_skipped(self):
        self.connect()
        self.assertTrue(google_ads.sync(self.db)["skipped"])

    def test_test_access_is_said_plainly_and_the_connection_kept(self):
        self.refuse = gac._FRIENDLY["DEVELOPER_TOKEN_NOT_APPROVED"]
        with self.assertRaises(GbpError) as cm:
            self.connect()
        self.assertEqual(cm.exception.status, 409)
        st = google_ads.status(self.db)
        self.assertTrue(st["connected"])
        self.assertIn("Test access", st["lastError"])
        self.assertEqual(marketing_ads._http(cm.exception).status_code, 409)

    def test_no_reachable_account_is_explained(self):
        with mock.patch.object(gac, "accessible_customers", lambda tok: []):
            with self.assertRaises(GbpError) as cm:
                self.connect()
        self.assertEqual(cm.exception.status, 400)
        self.assertIn("cannot see any Google Ads account", google_ads.status(self.db)["lastError"])

    def test_a_dead_google_grant_is_a_409_never_a_401(self):
        e = GbpError(gbp_client.RECONNECT, 401)
        self.assertEqual(marketing_ads._http(e).status_code, 409)

    def test_disconnect_forgets_the_token_and_keeps_the_figures(self):
        self.connect()
        google_ads.disconnect(self.db)
        self.assertFalse(google_ads.status(self.db)["connected"])
        self.assertGreater(self.db.query(models.MarketingAdsDaily).count(), 0)
        self.assertEqual(google_ads.summary(self.db), {"connected": False})


class CheckTests(_Case):
    def setUp(self):
        super().setUp()
        self.connect()
        self.extra = {}   # campaign id -> what Google has that Nexus has not synced

        def totals(tok, cid, start, end, login=""):
            out = {}
            for r in self.day_rows.get(cid, []):
                if start <= r["segments"]["date"] <= end:
                    c = r["campaign"]["id"]
                    m = out.setdefault(c, {"impressions": 0, "clicks": 0, "conversions": 0.0, "costMicros": 0})
                    for k in ("impressions", "clicks", "costMicros"):
                        m[k] += int(r["metrics"][k])
                    m["conversions"] += r["metrics"]["conversions"] + self.extra.get(c, 0)
            return [{"campaign": {"id": c, "name": f"C{c}"}, "metrics": {k: str(v) for k, v in m.items()}} for c, m in out.items()]

        actions = {ACCT: [{"conversionAction": {"id": "5", "name": "Calls from ads", "type": "AD_CALL", "status": "ENABLED", "primaryForGoal": True}}],
                   DIRECT: [{"conversionAction": {"id": "6", "name": "Reservation", "type": "WEBPAGE", "status": "ENABLED", "primaryForGoal": True}}]}
        by_action = {ACCT: [{"segments": {"conversionAction": f"customers/{ACCT}/conversionActions/5", "conversionActionName": "Calls from ads"},
                             "metrics": {"conversions": 4.0, "allConversions": 5.0}}], DIRECT: []}
        for name, fn in (("campaign_totals", totals), ("conversion_actions", lambda tok, cid, login="": actions.get(cid, [])),
                         ("conversions_by_action", lambda tok, cid, s, e, login="": by_action.get(cid, []))):
            p = mock.patch.object(gac, name, fn)
            p.start()
            self.addCleanup(p.stop)

    def run_check(self):
        return google_ads.check(self.db, TODAY.isoformat(), TODAY.isoformat())

    def test_a_synced_range_matches(self):
        out = self.run_check()
        self.assertTrue(out["matches"])
        acct = next(a for a in out["accounts"] if a["id"] == ACCT)
        self.assertEqual({r["measure"]: r["google"] for r in acct["totals"]}["spend"], 33.0)
        self.assertEqual(acct["campaigns"], [])

    def test_a_late_conversion_names_the_campaign(self):
        self.extra = {"1": 1.5}   # Google credited 1.5 more since the last sync
        out = self.run_check()
        self.assertFalse(out["matches"])
        acct = next(a for a in out["accounts"] if a["id"] == ACCT)
        self.assertEqual([c["name"] for c in acct["campaigns"]], ["C1"])
        row = acct["campaigns"][0]["rows"][0]
        self.assertEqual((row["measure"], row["google"], row["nexus"], row["difference"]), ("conversions", 3.5, 2.0, -1.5))

    def test_conversion_actions_and_whether_the_website_is_tracked(self):
        out = {a["id"]: a for a in self.run_check()["accounts"]}
        self.assertFalse(out[ACCT]["websiteTracked"])            # calls only
        self.assertEqual(out[ACCT]["actions"][0]["typeLabel"], "Call from an ad")
        self.assertEqual(out[ACCT]["actions"][0]["conversions"], 4.0)
        self.assertTrue(out[DIRECT]["websiteTracked"])

    def test_figures_from_an_account_no_longer_read_are_named(self):
        self.db.get(models.MarketingAdsAccount, DIRECT).active = False
        self.db.commit()
        out = self.run_check()
        self.assertFalse(out["matches"])
        self.assertEqual([(x["id"], x["spend"]) for x in out["notRead"]], [(DIRECT, 5.0)])


class ReportTests(_Case):
    def setUp(self):
        super().setUp()
        self.connect()
        self.map(**{f"{ACCT}|1": "Greens Valley Center", f"{ACCT}|2": "Greens Escondido"})

    def test_report_totals_campaigns_and_every_facility(self):
        r = google_ads.report(self.db, TODAY.isoformat(), TODAY.isoformat())
        self.assertEqual(r["rows"], [{"date": TODAY.isoformat(), "impressions": 3000, "clicks": 17, "conversions": 6.0, "spend": 38.0}])
        self.assertEqual(len(r["prevRows"]), 1)
        geo = {g["location"]: g for g in r["geoRows"]}
        self.assertEqual(geo["Greens Valley Center"]["spend"], 25.0)
        self.assertEqual(geo[google_ads.UNASSIGNED]["spend"], 5.0)     # the unmapped direct account
        camps = {c["name"]: c for c in r["campaigns"]}
        self.assertEqual(camps["Escondido - Local"]["status"], "Paused")
        self.assertEqual(camps["Valley Center - Brand"]["platform"], "Google Search")
        self.assertNotIn("Spring Sale", camps)                         # ended, nothing spent in range
        kw = r["keywordRows"][0]
        self.assertEqual((kw["keyword"], kw["clicks"], kw["spend"]), ("storage near me", 8, 14.0))
        self.assertEqual(r["monthSpend"], 38.0)

    def test_rows_keep_google_micros_so_the_total_matches_google(self):
        # Three days of $0.335: rounded to the cent each day they summed to
        # $1.02; Google's own total is $1.005.
        row = {"conversions": 1.0, "spend": 0.335}
        self.assertEqual(google_ads._round(row)["spend"], 0.335)
        self.assertAlmostEqual(sum(google_ads._round(row)["spend"] for _ in range(3)), 1.005)
        self.assertEqual(google_ads._round({"conversions": 1 / 3, "spend": 1.2345678})["spend"], 1.234568)

    def test_one_facility_scopes_everything_but_geo(self):
        r = google_ads.report(self.db, TODAY.isoformat(), TODAY.isoformat(), "Greens Valley Center")
        self.assertEqual(r["rows"][0]["spend"], 25.0)
        self.assertEqual([c["name"] for c in r["campaigns"]], ["Valley Center - Brand"])
        self.assertEqual(r["monthSpend"], 25.0)
        self.assertEqual(len(r["geoRows"]), 3)
        self.assertEqual(r["keywordRows"][0]["clicks"], 7)

    def test_bad_ranges_are_refused(self):
        for start, end in (("nope", "2026-10-01"), ("2026-10-02", "2026-10-01"), ("2023-01-01", "2026-10-01")):
            with self.assertRaises(GbpError) as cm:
                google_ads.report(self.db, start, end)
            self.assertEqual(cm.exception.status, 422)

    def test_summary_this_month_and_last(self):
        s = google_ads.summary(self.db)
        self.assertEqual((s["monthSpend"], s["prevMonthSpend"]), (38.0, 12.0))
        self.assertEqual(s["campaigns"][0]["name"], "Valley Center - Brand")

    def test_mapping_clears_with_unassigned_and_refuses_unknown_campaigns(self):
        self.map(**{f"{ACCT}|1": google_ads.UNASSIGNED})
        row = self.db.get(models.MarketingAdsCampaign, f"{ACCT}|1")
        self.assertEqual(row.facility_name, "")
        with self.assertRaises(GbpError) as cm:
            self.map(**{"nope|9": "Greens Fairfield"})
        self.assertEqual(cm.exception.status, 404)


class BudgetTests(_Case):
    def test_budgets_persist_and_bad_ones_are_refused(self):
        out = google_ads.set_budgets(self.db, {"Greens Valley Center": "5800", "Greens Escondido": 0}, ADMIN)
        self.assertEqual(out, {"Greens Valley Center": 5800.0, "Greens Escondido": 0.0})
        self.assertEqual(self.db.get(models.MarketingAdBudget, "Greens Valley Center").updated_by, ADMIN)
        for bad in ({"Greens Fairfield": -1}, {"Greens Fairfield": "lots"}, {"": 10}, {}):
            with self.assertRaises(GbpError):
                google_ads.set_budgets(self.db, bad, ADMIN)


class ClientTests(unittest.TestCase):
    def test_search_sends_both_ids_and_flattens_the_stream(self):
        seen = {}

        def fake(method, url, **kw):
            seen.update(url=url, headers=kw["headers"], body=kw["json"])
            return httpx.Response(200, json=[{"results": [{"a": 1}]}, {"results": [{"a": 2}]}])
        with mock.patch.object(httpx, "request", fake):
            rows = gac.search("acc", ACCT, "SELECT campaign.id FROM campaign", MANAGER)
        self.assertEqual(rows, [{"a": 1}, {"a": 2}])
        self.assertTrue(seen["url"].endswith(f"/customers/{ACCT}/googleAds:searchStream"))
        self.assertEqual(seen["headers"]["login-customer-id"], MANAGER)
        self.assertNotIn("developer-token", seen["headers"])     # retired by Google on Sep 9, 2026

    def test_errors_use_googles_detail_code(self):
        body = {"error": {"code": 403, "message": "The caller does not have permission", "details": [
            {"errors": [{"errorCode": {"authorizationError": "DEVELOPER_TOKEN_NOT_APPROVED"}, "message": "test only"}]}]}}
        with mock.patch.object(httpx, "request", lambda *a, **k: httpx.Response(403, json=body)):
            with self.assertRaises(GbpError) as cm:
                gac.search("acc", ACCT, "SELECT customer.id FROM customer")
        self.assertIn("Test access", str(cm.exception))
        self.assertEqual(cm.exception.status, 403)

    def test_network_failure_is_a_503(self):
        def boom(*a, **k):
            raise httpx.ConnectTimeout("slow")
        with mock.patch.object(httpx, "request", boom):
            with self.assertRaises(GbpError) as cm:
                gac.accessible_customers("acc")
        self.assertEqual((cm.exception.status, cm.exception.transport), (503, True))

    def test_ids_are_cleaned(self):
        self.assertEqual([gac.clean_id(x) for x in ("123-456-7890", "customers/42", "abc")], ["1234567890", "42", ""])


class MarketingFixesTests(_Case):
    """The 12/02/2026 Marketing pass: removed campaigns, colliding syncs, a
    Sync Now that never waits, and the monthly budget on the main bell."""
    AMY = "amy@greensglobal.com"

    def setUp(self):
        super().setUp()
        for m in (models.NexusNotification, models.NexusGroup, models.NexusGroupMember):
            self.db.query(m).delete()
        self.db.add(models.NexusGroup(id="g1", name="Marketing", allowed_modules="marketing:editor"))
        self.db.add(models.NexusGroup(id="g2", name="Viewers", allowed_modules="marketing:viewer"))
        self.db.add(models.NexusGroupMember(group_id="g1", email=self.AMY))
        self.db.add(models.NexusGroupMember(group_id="g2", email="viewer@greensglobal.com"))
        self.db.commit()

    def test_a_campaign_google_stops_listing_is_removed_never_active(self):
        self.connect()
        self.map(**{f"{ACCT}|3": "Greens Murrieta"})
        self.day_rows[ACCT].append(_day("3", TODAY, 2, 7.0))
        self.campaign_rows[ACCT] = [r for r in self.campaign_rows[ACCT] if r["campaign"]["id"] != "3"]
        google_ads.sync(self.db, force=True)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.MarketingAdsCampaign, f"{ACCT}|3").status, "REMOVED")   # kept, not deleted
        self.assertNotIn(f"{ACCT}|3", [c["id"] for c in google_ads.campaigns_for_mapping(self.db)])
        self.assertEqual(google_ads.status(self.db)["campaignCount"], 3)
        rep = google_ads.report(self.db, TODAY.isoformat(), TODAY.isoformat())
        [gone] = [c for c in rep["campaigns"] if c["id"] == f"{ACCT}|3"]
        self.assertEqual((gone["status"], gone["spend"]), ("Completed", 7.0))   # its spend still counts
        self.assertIn("Greens Murrieta", [g["location"] for g in rep["geoRows"]])
        self.day_rows[ACCT] = [r for r in self.day_rows[ACCT] if r["campaign"]["id"] != "3"]
        google_ads.sync(self.db, force=True)
        rep = google_ads.report(self.db, TODAY.isoformat(), TODAY.isoformat())
        self.assertNotIn(f"{ACCT}|3", [c["id"] for c in rep["campaigns"]])   # nothing spent: not listed

    def test_two_syncs_colliding_answer_409_never_500(self):
        from sqlalchemy.exc import IntegrityError
        self.connect()
        with mock.patch.object(google_ads, "_sync_account", side_effect=IntegrityError("INSERT", {}, Exception("dup"))):
            with self.assertRaises(GbpError) as cm:
                google_ads.sync(self.db, force=True)
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(marketing_ads._http(cm.exception).status_code, 409)
        self.assertTrue(google_ads.sync(self.db, force=True)["accounts"])   # the session is usable again

    def test_sync_now_never_waits_for_a_running_sync(self):
        self.assertTrue(google_ads._sync_lock.acquire(blocking=False))
        try:
            with self.assertRaises(GbpError) as cm:
                google_ads.sync(self.db, wait=False)
            self.assertEqual((cm.exception.status, str(cm.exception)), (409, gbp.BUSY))
        finally:
            google_ads._sync_lock.release()

    def _bells(self):
        self.db.expire_all()
        return self.db.query(models.NexusNotification).filter_by(type="ads_budget").all()

    def test_no_budget_rings_nothing(self):
        self.connect()
        self.assertEqual(self._bells(), [])

    def test_the_budget_bell_is_one_row_that_turns_from_90_to_100(self):
        # This month so far: $25 + $8 + $5 = $38 (the last-month day is not counted).
        google_ads.set_budgets(self.db, {"Greens Murrieta": 30, "Greens Fresno": 12}, ADMIN)   # $42 -> 90%
        self.connect()
        [bell] = self._bells()
        self.assertEqual(bell.recipient, self.AMY)                     # editors only, never the viewer
        self.assertEqual(bell.title, "Google Ads Budget Nearly Used")
        self.assertEqual(bell.body, "90% of this month's $42 Google Ads budget is spent ($38).")
        self.assertEqual(json.loads(bell.action), {"view": "marketing", "sub": "marketing-ads"})
        self.assertEqual(bell.ref_id, f"ads-budget:{TODAY:%Y-%m}")
        bell.read_by, bell.closed_by = self.AMY, self.AMY
        self.db.commit()
        google_ads.sync(self.db, force=True)
        self.assertEqual(len(self._bells()), 1)                        # rung once
        google_ads.set_budgets(self.db, {"Greens Murrieta": 30, "Greens Fresno": 0}, ADMIN)    # $30 -> 127%
        google_ads.sync(self.db, force=True)
        [over] = self._bells()
        self.assertEqual(over.id, bell.id)                             # the same row, updated
        self.assertEqual(over.title, "Google Ads Monthly Budget Exceeded")
        self.assertEqual(over.body, "Google Ads spend this month is $38, 27% over the $30 budget.")
        self.assertEqual((over.read_by, over.closed_by), ("", ""))     # shown again

    def test_over_budget_is_shown_on_top_and_pushed_any_other_move_is_quiet(self):
        import push
        self.db.add(models.NexusPushSubscription(id="ps_1", email=self.AMY, endpoint="https://push.example/1"))
        self.db.query(models.NexusPushOutbox).delete()
        self.db.commit()
        # Amy turned budget alerts on in her Push Settings (pushes are priority
        # bells only by default - Neil, 12/31/2026).
        with mock.patch.object(push, "configured", return_value=True), \
             mock.patch.object(push, "wants_push", return_value=True):
            google_ads.set_budgets(self.db, {"Greens Murrieta": 42}, ADMIN)   # $38 of $42: 90%
            self.connect()
            [bell] = self._bells()
            first = bell.created_at
            bell.created_at, bell.read_by = "2026-01-01T00:00:00", self.AMY
            self.db.commit()
            pushes = self.db.query(models.NexusPushOutbox).count()      # the new row's own push
            google_ads.set_budgets(self.db, {"Greens Murrieta": 30}, ADMIN)   # 127%
            google_ads.sync(self.db, force=True)
            [over] = self._bells()
            self.assertEqual(over.title, google_ads.BUDGET_OVER)
            self.assertGreater(over.created_at, "2026-01-01T00:00:00")  # back on top
            self.assertTrue(first)
            self.assertEqual(self.db.query(models.NexusPushOutbox).count(), pushes + 1)
            [last] = self.db.query(models.NexusPushOutbox).order_by(models.NexusPushOutbox.created_at.desc()).limit(1)
            self.assertEqual((last.email, last.title), (self.AMY, google_ads.BUDGET_OVER))

            over.read_by = self.AMY
            self.db.commit()
            google_ads.set_budgets(self.db, {"Greens Murrieta": 40}, ADMIN)   # raised: 95%
            google_ads.sync(self.db, force=True)
            [near] = self._bells()
            self.assertEqual((near.title, near.read_by), (google_ads.BUDGET_NEAR, self.AMY))   # quiet
            self.assertIn("95% of this month's $40", near.body)
            google_ads.set_budgets(self.db, {"Greens Murrieta": 100}, ADMIN)  # 38%
            google_ads.sync(self.db, force=True)
            [under] = self._bells()
            self.assertEqual((under.title, under.read_by), (google_ads.BUDGET_UNDER, self.AMY))
            self.assertIn("38% of this month's $100", under.body)
            self.assertEqual(self.db.query(models.NexusPushOutbox).count(), pushes + 1)   # nothing more pushed

    def _mix_currencies(self):
        self.db.get(models.MarketingAdsAccount, DIRECT).currency = "INR"
        self.db.commit()

    def test_one_currency_is_named_mixed_ones_are_flagged_never_converted(self):
        self.connect()
        rep = google_ads.report(self.db, TODAY.isoformat(), TODAY.isoformat())
        self.assertEqual((rep["currency"], rep["mixedCurrency"]), ("USD", False))
        self._mix_currencies()
        rep = google_ads.report(self.db, TODAY.isoformat(), TODAY.isoformat())
        self.assertEqual((rep["currency"], rep["mixedCurrency"]), ("", True))
        self.assertEqual(rep["monthSpend"], 38.0)                       # summed as stored, not converted

    def test_mixed_currencies_ring_no_budget_bell(self):
        self.connect()
        self._mix_currencies()
        google_ads.set_budgets(self.db, {"Greens Murrieta": 30}, ADMIN)   # 127% if it were one currency
        google_ads._bell_budget(self.db)
        self.assertEqual(self._bells(), [])

    def test_sync_now_after_a_failed_sync_says_so_never_up_to_date(self):
        self.connect()
        self.refuse = "Google Ads said: quota"
        with self.assertRaises(GbpError):
            google_ads.sync(self.db, force=True)                # the 2-hour sync fails
        with self.assertRaises(GbpError) as cm:
            google_ads.sync(self.db, wait=False)
        self.assertEqual((cm.exception.status, str(cm.exception)), (409, gbp.FAILED_RECENTLY))

    def test_an_account_failing_mid_pull_marks_nothing_removed(self):
        self.connect()
        self.campaign_rows[ACCT] = self.campaign_rows[ACCT][:1]
        self.refuse = "Google Ads said: the answer stopped part way"
        with self.assertRaises(GbpError):
            google_ads.sync(self.db, force=True)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.MarketingAdsCampaign, f"{ACCT}|3").status, "ENABLED")
        stream = [{"results": [_camp("1", "A")]}, {"error": {"code": 500, "message": "Internal error encountered."}}]
        with mock.patch.object(gac, "_send", return_value=stream):
            with self.assertRaises(GbpError) as cm:
                gac.search("acc", ACCT, "SELECT campaign.id FROM campaign")
        self.assertIn("Internal error encountered.", str(cm.exception))

    def test_under_90_percent_rings_nothing(self):
        google_ads.set_budgets(self.db, {"Greens Murrieta": 18_000}, ADMIN)
        self.connect()
        self.assertEqual(self._bells(), [])
        self.assertEqual(google_ads._money(18000), "$18,000")



class ClockTests(unittest.TestCase):
    def test_this_month_turns_over_on_california_s_clock(self):
        from datetime import datetime as real, timezone as tz

        class Fake(real):
            @classmethod
            def now(cls, zone=None):
                at = real(2026, 12, 1, 3, 0, tzinfo=tz.utc)   # 7 PM 11/30 in California
                return at.astimezone(zone) if zone else at
        with mock.patch.object(google_ads, "datetime", Fake):
            self.assertEqual(google_ads._today().isoformat(), "2026-11-30")


if __name__ == "__main__":
    unittest.main()
