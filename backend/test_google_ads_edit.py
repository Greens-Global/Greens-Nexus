"""
Changing Google Ads from Nexus (Neil, 12/10/2026) - google_ads_edit.py.

Google is faked at google_ads_client's functions, in the shapes the Google
Ads REST API documents, so this runs with no network:
  - Manager and above only, never under Act As, only on the caller's places;
  - pausing and the daily budget send ONE update each (whole cents, the
    budget's own resource), keep Nexus's mirror in step and are logged;
  - Google never answering is said plainly, logged, and never sent twice;
  - keywords and ads are checked against THIS campaign before a change;
  - typed keywords lose their match marks and repeats;
  - a responsive search ad is held to Google's limits;
  - a new campaign is ONE all-or-nothing call, aimed around the property's
    Cubby map point and mapped to the property; a create Google never
    answered is looked up by name, never made twice.

Run with: python -m unittest test_google_ads_edit
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import HTTPException  # noqa: E402

import database           # noqa: E402
import google_ads         # noqa: E402
import google_ads_client as gac  # noqa: E402
import google_ads_edit as edit  # noqa: E402
import models             # noqa: E402
from gbp_client import GbpError  # noqa: E402
from routers import marketing_ads  # noqa: E402

ACCT, MGR = "100", "900"
ME = "manager@greensglobal.com"
RSA = {"finalUrl": "https://greensstorage.com/murrieta", "headlines": ["Storage in Murrieta", "Climate Control", "Rent Online Today"],
       "descriptions": ["Clean, secure units near you.", "Reserve in minutes - no deposit."]}


def _detail(status="ENABLED", amount=50_000_000, shared=False):
    return {"campaign": {"id": "1", "name": "Murrieta - Search", "status": status, "servingStatus": "SERVING",
                         "advertisingChannelType": "SEARCH", "biddingStrategyType": "TARGET_SPEND"},
            "campaignBudget": {"resourceName": f"customers/{ACCT}/campaignBudgets/77", "amountMicros": str(amount),
                               "explicitlyShared": shared, "referenceCount": "2" if shared else "1"}}


class _Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.MarketingAdsAccount, models.MarketingAdsCampaign, models.MarketingAdsChange,
                  models.CubbyFacility, models.MarketingAdBudget):
            self.db.query(m).delete()
        self.db.add(models.MarketingAdsAccount(id=ACCT, name="Greens Storage", currency="USD", manager_id=MGR, active=True))
        self.db.add(models.MarketingAdsCampaign(id=f"{ACCT}|1", customer_id=ACCT, campaign_id="1", name="Murrieta - Search",
                                                status="ENABLED", channel="SEARCH", daily_budget=50, facility_name="Greens Murrieta"))
        self.db.add(models.MarketingAdsCampaign(id=f"{ACCT}|2", customer_id=ACCT, campaign_id="2", name="Other - Search",
                                                status="ENABLED", channel="SEARCH", daily_budget=20, facility_name="Greens Kadakia"))
        self.db.add(models.CubbyFacility(facility_id="f1", name="Greens Storage Murrieta", enabled=True,
                                         data={"latitude": 33.5539, "longitude": -117.2139}))
        self.db.add(models.CubbyFacility(facility_id="f2", name="Greens Storage Nowhere", enabled=True, data={}))
        self.db.commit()
        self.sent = []
        self.mutate_error = None

        def mutate(token, customer, service, ops, login=""):
            self.sent.append((customer, service, ops, login))
            if self.mutate_error:
                raise self.mutate_error
            return [{"resourceName": "x"}]
        self.patches = [
            mock.patch.object(google_ads, "_token", return_value=(None, "tok")),
            mock.patch.object(gac, "mutate", side_effect=mutate),
            mock.patch.object(gac, "campaign_detail", side_effect=lambda *a: _detail()),
            mock.patch.object(gac, "ad_groups", return_value=[{"adGroup": {"id": "5", "name": "Main", "status": "ENABLED",
                                                                          "cpcBidMicros": "1500000"}}]),
            mock.patch.object(gac, "keywords", return_value=[
                {"adGroup": {"id": "5"}, "adGroupCriterion": {"criterionId": "11", "keyword": {"text": "storage murrieta",
                                                                                                  "matchType": "PHRASE"},
                                                               "status": "ENABLED", "cpcBidMicros": "0"}},
                {"adGroup": {"id": "5"}, "adGroupCriterion": {"criterionId": "12", "negative": True,
                                                               "keyword": {"text": "free", "matchType": "BROAD"}}}]),
            mock.patch.object(gac, "negative_keywords", return_value=[
                {"campaignCriterion": {"criterionId": "40", "keyword": {"text": "jobs", "matchType": "BROAD"}}}]),
            mock.patch.object(gac, "ads", return_value=[
                {"adGroup": {"id": "5"}, "adGroupAd": {"status": "ENABLED", "policySummary": {"approvalStatus": "APPROVED"},
                                                       "ad": {"id": "900", "type": "RESPONSIVE_SEARCH_AD",
                                                              "finalUrls": ["https://greensstorage.com"],
                                                              "responsiveSearchAd": {"headlines": [{"text": "A"}],
                                                                                     "descriptions": [{"text": "B"}]}}}}]),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.db.close()

    def changes(self):
        return self.db.query(models.MarketingAdsChange).order_by(models.MarketingAdsChange.at).all()


class WhoMayChange(_Case):
    def test_below_manager_is_refused_in_words(self):
        with self.assertRaises(HTTPException) as e:
            marketing_ads.can_change({"email": "e@x.com", "level": 2})
        self.assertEqual(e.exception.status_code, 403)
        self.assertIn("Managers and above", e.exception.detail)
        self.assertEqual(marketing_ads.can_change({"email": ME, "level": 3})["email"], ME)

    def test_act_as_is_refused(self):
        with self.assertRaises(HTTPException) as e:
            marketing_ads.can_change({"email": ME, "level": 5, "acting_as": "x@y.com"})
        self.assertEqual(e.exception.status_code, 403)

    def test_a_campaign_outside_the_callers_places_is_not_found(self):
        with self.assertRaises(GbpError) as e:
            edit.change_campaign(self.db, ACCT, "2", {"status": "PAUSED"}, ME, {"Greens Murrieta"})
        self.assertEqual(e.exception.status, 404)
        self.assertEqual(self.sent, [])

    def test_an_unknown_campaign_is_not_found(self):
        with self.assertRaises(GbpError):
            edit.detail(self.db, ACCT, "999", None, True)


class Campaigns(_Case):
    def test_pause_sends_one_update_through_the_manager_and_is_logged(self):
        edit.change_campaign(self.db, ACCT, "1", {"status": "PAUSED"}, ME, None)
        self.assertEqual(len(self.sent), 1)
        cust, service, ops, login = self.sent[0]
        self.assertEqual((cust, service, login), (ACCT, "campaigns", MGR))
        self.assertEqual(ops, [{"update": {"resourceName": f"customers/{ACCT}/campaigns/1", "status": "PAUSED"},
                                "updateMask": "status"}])
        self.db.expire_all()
        self.assertEqual(self.db.get(models.MarketingAdsCampaign, f"{ACCT}|1").status, "PAUSED")
        (c,) = self.changes()
        self.assertTrue(c.ok)
        self.assertEqual((c.kind, c.actor, c.before, c.after), ("campaign_status", ME, {"status": "ENABLED"},
                                                                 {"status": "PAUSED"}))

    def test_the_same_status_sends_nothing(self):
        edit.change_campaign(self.db, ACCT, "1", {"status": "ENABLED"}, ME, None)
        self.assertEqual(self.sent, [])

    def test_daily_budget_is_whole_cents_on_the_budgets_own_resource(self):
        edit.change_campaign(self.db, ACCT, "1", {"dailyBudget": "62.499"}, ME, None)
        (_c, service, ops, _l), = self.sent
        self.assertEqual(service, "campaignBudgets")
        self.assertEqual(ops[0]["update"], {"resourceName": f"customers/{ACCT}/campaignBudgets/77", "amountMicros": "62500000"})
        self.assertEqual(ops[0]["updateMask"], "amountMicros")
        self.db.expire_all()
        self.assertEqual(self.db.get(models.MarketingAdsCampaign, f"{ACCT}|1").daily_budget, 62.5)
        self.assertIn("$50.00 to $62.50", self.changes()[0].summary)

    def test_bad_budgets_are_refused_before_google(self):
        for bad in ("abc", 0, -5, 1_000_000):
            with self.assertRaises(GbpError):
                edit.change_campaign(self.db, ACCT, "1", {"dailyBudget": bad}, ME, None)
        self.assertEqual(self.sent, [])

    def test_no_answer_from_google_is_said_logged_and_never_resent(self):
        self.mutate_error = GbpError("Could not reach Google Ads", 503, transport=True)
        with self.assertRaises(GbpError) as e:
            edit.change_campaign(self.db, ACCT, "1", {"status": "PAUSED"}, ME, None)
        self.assertEqual(e.exception.status, 503)
        self.assertIn("may or may not have been made", str(e.exception))
        self.assertEqual(len(self.sent), 1)
        (c,) = self.changes()
        self.assertFalse(c.ok)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.MarketingAdsCampaign, f"{ACCT}|1").status, "ENABLED")

    def test_a_refusal_keeps_googles_words_and_the_log_row(self):
        self.mutate_error = GbpError("Google Ads said: budget too low", 400)
        with self.assertRaises(GbpError):
            edit.change_campaign(self.db, ACCT, "1", {"dailyBudget": 5}, ME, None)
        (c,) = self.changes()
        self.assertEqual((c.ok, c.error), (False, "Google Ads said: budget too low"))

    def test_remove_marks_the_mirror_removed(self):
        edit.remove_campaign(self.db, ACCT, "1", ME, None)
        self.assertEqual(self.sent[0][2], [{"remove": f"customers/{ACCT}/campaigns/1"}])
        self.db.expire_all()
        self.assertEqual(self.db.get(models.MarketingAdsCampaign, f"{ACCT}|1").status, "REMOVED")

    def test_detail_reads_google_live(self):
        with mock.patch.object(gac, "campaign_detail", return_value=_detail(shared=True)):
            d = edit.detail(self.db, ACCT, "1", None, False)
        self.assertEqual(d["campaign"]["dailyBudget"], 50.0)
        self.assertTrue(d["campaign"]["budgetShared"])
        self.assertEqual(d["campaign"]["biddingWords"], "Maximize Clicks")
        self.assertEqual([k["text"] for k in d["keywords"]], ["storage murrieta"])   # a negative is not a keyword
        self.assertEqual(d["negatives"], [{"id": "40", "text": "jobs", "match": "BROAD"}])
        self.assertEqual(d["ads"][0]["approval"], "Approved")
        self.assertTrue(d["ads"][0]["editable"])
        self.assertFalse(d["canChange"])


class Keywords(_Case):
    def test_typed_keywords_lose_marks_and_repeats(self):
        n = edit.add_keywords(self.db, ACCT, "1", {"adGroupId": "5", "keywords": '[storage near me]\n"Storage Near Me", boat storage',
                                                   "matchType": "exact", "bid": "1.25"}, ME, None)
        self.assertEqual(n, 2)
        ops = self.sent[0][2]
        self.assertEqual([o["create"]["keyword"] for o in ops],
                         [{"text": "storage near me", "matchType": "EXACT"}, {"text": "boat storage", "matchType": "EXACT"}])
        self.assertEqual(ops[0]["create"]["adGroup"], f"customers/{ACCT}/adGroups/5")
        self.assertEqual(ops[0]["create"]["cpcBidMicros"], "1250000")

    def test_an_ad_group_of_another_campaign_is_refused(self):
        with self.assertRaises(GbpError) as e:
            edit.add_keywords(self.db, ACCT, "1", {"adGroupId": "6", "keywords": "x"}, ME, None)
        self.assertEqual(e.exception.status, 404)
        self.assertEqual(self.sent, [])

    def test_a_keyword_of_another_campaign_is_refused(self):
        with self.assertRaises(GbpError):
            edit.change_keyword(self.db, ACCT, "1", "5", "99", {"status": "PAUSED"}, ME, None)
        with self.assertRaises(GbpError):
            edit.remove_keyword(self.db, ACCT, "1", "5", "99", ME, None)
        self.assertEqual(self.sent, [])

    def test_pause_and_bid_in_one_update(self):
        edit.change_keyword(self.db, ACCT, "1", "5", "11", {"status": "PAUSED", "bid": 2}, ME, None)
        op = self.sent[0][2][0]
        self.assertEqual(op["update"]["resourceName"], f"customers/{ACCT}/adGroupCriteria/5~11")
        self.assertEqual(op["updateMask"], "status,cpcBidMicros")

    def test_too_long_keywords_are_refused(self):
        with self.assertRaises(GbpError):
            edit.add_keywords(self.db, ACCT, "1", {"adGroupId": "5", "keywords": "a " * 11}, ME, None)
        with self.assertRaises(GbpError):
            edit.add_keywords(self.db, ACCT, "1", {"adGroupId": "5", "keywords": ""}, ME, None)

    def test_negatives_are_on_the_campaign(self):
        edit.add_negatives(self.db, ACCT, "1", {"keywords": ["jobs", "free"], "matchType": "BROAD"}, ME, None)
        op = self.sent[0][2][0]["create"]
        self.assertEqual((op["campaign"], op["negative"]), (f"customers/{ACCT}/campaigns/1", True))
        edit.remove_negative(self.db, ACCT, "1", "40", ME, None, "jobs")
        self.assertEqual(self.sent[1][2], [{"remove": f"customers/{ACCT}/campaignCriteria/1~40"}])

    def test_ad_group_add_and_change(self):
        edit.add_ad_group(self.db, ACCT, "1", {"name": " Boat  Storage ", "bid": 1}, ME, None)
        self.assertEqual(self.sent[0][2][0]["create"]["name"], "Boat Storage")
        edit.change_ad_group(self.db, ACCT, "1", "5", {"status": "PAUSED"}, ME, None)
        self.assertEqual(self.sent[1][2][0]["updateMask"], "status")


class Ads(_Case):
    def test_an_edit_replaces_the_words_with_a_mask(self):
        edit.change_ad(self.db, ACCT, "1", "5", "900", {**RSA, "path1": "units"}, ME, None)
        (_c, service, ops, _l), = self.sent
        self.assertEqual(service, "ads")
        up = ops[0]["update"]
        self.assertEqual(up["resourceName"], f"customers/{ACCT}/ads/900")
        self.assertEqual(up["finalUrls"], [RSA["finalUrl"]])
        self.assertEqual([h["text"] for h in up["responsiveSearchAd"]["headlines"]], RSA["headlines"])
        self.assertEqual(up["responsiveSearchAd"]["path1"], "units")
        self.assertIn("responsiveSearchAd.headlines", ops[0]["updateMask"])

    def test_googles_limits(self):
        for bad in ({**RSA, "headlines": ["x" * 31, "b", "c"]}, {**RSA, "headlines": ["a", "b"]},
                    {**RSA, "descriptions": ["one"]}, {**RSA, "finalUrl": "greensstorage"},
                    {**RSA, "headlines": ["a", "A", "c"]}, {**RSA, "path1": "two words"}):
            with self.assertRaises(GbpError):
                edit.change_ad(self.db, ACCT, "1", "5", "900", bad, ME, None)
        self.assertEqual(self.sent, [])

    def test_an_ad_of_another_campaign_is_refused(self):
        with self.assertRaises(GbpError):
            edit.change_ad(self.db, ACCT, "1", "5", "901", {"status": "PAUSED"}, ME, None)

    def test_pause_new_and_remove(self):
        edit.change_ad(self.db, ACCT, "1", "5", "900", {"status": "PAUSED"}, ME, None)
        self.assertEqual(self.sent[0][2][0]["update"]["resourceName"], f"customers/{ACCT}/adGroupAds/5~900")
        edit.add_ad(self.db, ACCT, "1", {**RSA, "adGroupId": "5"}, ME, None)
        self.assertEqual(self.sent[1][1], "adGroupAds")
        edit.remove_ad(self.db, ACCT, "1", "5", "900", ME, None)
        self.assertEqual(self.sent[2][2], [{"remove": f"customers/{ACCT}/adGroupAds/5~900"}])


class NewCampaign(_Case):
    BODY = {"facility": "Greens Murrieta", "name": "Murrieta - New", "dailyBudget": 25, "bidding": "clicks",
            "radiusMiles": 8, "keywords": "storage murrieta\nself storage", "matchType": "PHRASE", **RSA}

    def test_one_call_aimed_around_the_property_and_mapped(self):
        answer = [{"campaignBudgetResult": {"resourceName": f"customers/{ACCT}/campaignBudgets/1"}},
                  {"campaignResult": {"resourceName": f"customers/{ACCT}/campaigns/555"}}]
        with mock.patch.object(gac, "mutate_all", return_value=answer) as m:
            out = edit.create_campaign(self.db, dict(self.BODY), ME, None)
        self.assertEqual(out["campaignId"], "555")
        m.assert_called_once()
        _tok, cust, ops, login = m.call_args.args
        self.assertEqual((cust, login), (ACCT, MGR))
        kinds = [next(iter(o)) for o in ops]
        self.assertEqual(kinds[:5], ["campaignBudgetOperation", "campaignOperation", "campaignCriterionOperation",
                                     "campaignCriterionOperation", "adGroupOperation"])
        self.assertEqual(kinds[-1], "adGroupAdOperation")
        self.assertEqual(kinds.count("adGroupCriterionOperation"), 2)
        camp = ops[1]["campaignOperation"]["create"]
        self.assertEqual((camp["status"], camp["advertisingChannelType"], camp["targetSpend"]), ("PAUSED", "SEARCH", {}))
        self.assertEqual(camp["containsEuPoliticalAdvertising"], "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING")
        prox = ops[2]["campaignCriterionOperation"]["create"]["proximity"]
        self.assertEqual(prox["geoPoint"], {"latitudeInMicroDegrees": 33553900, "longitudeInMicroDegrees": -117213900})
        self.assertEqual((prox["radius"], prox["radiusUnits"]), (8.0, "MILES"))
        self.assertEqual(ops[0]["campaignBudgetOperation"]["create"]["amountMicros"], "25000000")
        row = self.db.get(models.MarketingAdsCampaign, f"{ACCT}|555")
        self.assertEqual((row.facility_name, row.status, row.daily_budget), ("Greens Murrieta", "PAUSED", 25.0))
        self.assertEqual(self.changes()[-1].kind, "campaign_create")

    def test_manual_bidding_needs_a_bid(self):
        with mock.patch.object(gac, "mutate_all") as m, self.assertRaises(GbpError):
            edit.create_campaign(self.db, {**self.BODY, "bidding": "manual"}, ME, None)
        m.assert_not_called()

    def test_refusals_before_google(self):
        cases = [{**self.BODY, "name": "Murrieta - Search"},          # the account already has it
                 {**self.BODY, "facility": "Greens Nowhere"},        # no map point in Cubby
                 {**self.BODY, "facility": "Somewhere Else"},        # not a property
                 {**self.BODY, "radiusMiles": 500}]
        with mock.patch.object(gac, "mutate_all") as m:
            for body in cases:
                with self.assertRaises(GbpError):
                    edit.create_campaign(self.db, body, ME, None)
            with self.assertRaises(GbpError):
                edit.create_campaign(self.db, dict(self.BODY), ME, {"Greens Kadakia"})
        m.assert_not_called()

    def test_no_answer_then_found_by_name_is_made_once(self):
        err = GbpError("Could not reach Google Ads", 503, transport=True)
        with mock.patch.object(gac, "mutate_all", side_effect=err) as m, \
                mock.patch.object(gac, "campaign_by_name", return_value=[{"campaign": {"id": "777", "name": "Murrieta - New"}}]):
            out = edit.create_campaign(self.db, dict(self.BODY), ME, None)
        self.assertEqual(m.call_count, 1)
        self.assertEqual(out["campaignId"], "777")
        self.assertEqual(self.db.get(models.MarketingAdsCampaign, f"{ACCT}|777").facility_name, "Greens Murrieta")

    def test_no_answer_and_not_found_says_check_first(self):
        err = GbpError("Could not reach Google Ads", 503, transport=True)
        with mock.patch.object(gac, "mutate_all", side_effect=err), \
                mock.patch.object(gac, "campaign_by_name", return_value=[]):
            with self.assertRaises(GbpError) as e:
                edit.create_campaign(self.db, dict(self.BODY), ME, None)
        self.assertIn("not made twice", str(e.exception))
        self.assertFalse(self.changes()[-1].ok)

    def test_choices_say_which_properties_can_be_aimed(self):
        out = edit.new_campaign_choices(self.db, None)
        points = {p["name"]: p["hasPoint"] for p in out["properties"]}
        self.assertTrue(points["Greens Murrieta"])
        self.assertFalse(points["Greens Nowhere"])
        self.assertEqual(out["accounts"][0]["id"], ACCT)


class Client(unittest.TestCase):
    def test_mutate_posts_operations_once_through_the_manager(self):
        import httpx
        calls = []

        def fake(method, url, **kw):
            calls.append((method, url, kw))
            return httpx.Response(200, json={"results": [{"resourceName": "customers/1/campaigns/2"}]},
                                  request=httpx.Request(method, url))
        with mock.patch.object(httpx, "request", side_effect=fake):
            out = gac.mutate("tok", "1", "campaigns", [{"remove": "customers/1/campaigns/2"}], "9")
        self.assertEqual(out, [{"resourceName": "customers/1/campaigns/2"}])
        (method, url, kw), = calls
        self.assertTrue(url.endswith("/customers/1/campaigns:mutate"))
        self.assertEqual(kw["headers"]["login-customer-id"], "9")

    def test_a_name_with_a_quote_is_escaped(self):
        with mock.patch.object(gac, "search", return_value=[]) as s:
            gac.campaign_by_name("tok", "1", "Bob's Storage")
        self.assertIn("'Bob\\'s Storage'", s.call_args.args[2])


if __name__ == "__main__":
    unittest.main()
