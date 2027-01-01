"""
One Place, the property page's place lines (Neil, 12/05/2026) - place_view.py
and GET /property-assets/{id}/place.

  * each section is read by its own module's rule and is None (not drawn) for
    a caller that rule would not let in;
  * Operations carries counts only - never a dollar figure, never a tenant -
    and follows the facility reach in Settings > Operations;
  * On Site Today: clocked in, on break or on today's shared schedule at one of
    the property's work sites; a person who clocked out, a cancelled day and
    another site's people are left out; the caller's company wall holds;
  * the tasks are the facility's own Tasks project, by Tasks' visibility rule;
  * Marketing reads only what the Google syncs stored;
  * a deal is named only to someone Investor Relations lets in;
  * the route answers 404 for a private property, a vehicle and a stranger;
  * from Operations (GET /facility-ops/places): a facility names its property
    only to someone who could open it, counts its open tickets and jobs by
    their own rules, and is left out for a caller outside its reach;
  * the place index (GET /property-assets/place-index) maps a facility, a
    work site, a Marketing site and a ledger entity to a property only when
    the caller may open that property; a lease's property is the one picked
    on it, else the one place that keeps its books.

Throwaway sqlite file, no network. Run: python -m pytest test_place_view.py -q
"""
import json
import os
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import FastAPI                        # noqa: E402
from fastapi.testclient import TestClient          # noqa: E402

import cache                                       # noqa: E402
import database                                    # noqa: E402
import models                                      # noqa: E402
import place_view as PV                            # noqa: E402
import ticket_property_link as L                   # noqa: E402
from auth import get_current_user                  # noqa: E402
from routers import place_connections as PC        # noqa: E402

SUPER = {"email": "neil@greensglobal.com", "role": "owner", "level": 5}
ADMIN = {"email": "admin@greensglobal.com", "role": "administrator", "level": 4}
MANAGER = {"email": "manager@greensglobal.com", "role": "manager", "level": 3}
SUPERVISOR = {"email": "lead@greensglobal.com", "role": "supervisor", "level": 2}
STAFF = {"email": "staff@greensglobal.com", "role": "employee", "level": 1}
PLANNER = {"email": "planner@greensglobal.com", "role": "employee", "level": 1}
MARKETER = {"email": "marketer@greensglobal.com", "role": "employee", "level": 1}
GUEST = {"email": "guest@outside.test", "role": "employee", "level": 1, "external": True}
PEOPLE = (SUPER, ADMIN, MANAGER, SUPERVISOR, STAFF, PLANNER, MARKETER)

DAY = "2026-12-05"


def _prop(pid, name, **payload):
    return models.PropertyAsset(id=pid, name=name, asset_type="Self-Storage", parent_id="",
                                payload={"kind": "property", "name": name, **payload})


class PlaceViewTests(unittest.TestCase):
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
        for m in (models.PropertyAsset, models.CubbyFacility, models.CubbyDailySnapshot, models.HrWorkSite,
                  models.HrEntity, models.IrFund, models.NexusSetting, models.NexusEmployee, models.NexusRole,
                  models.NexusGroup, models.NexusGroupMember, models.OpsAccessRule, models.TimePunch,
                  models.ScheduledShift, models.ShiftGroup, models.TaskProject, models.Task,
                  models.MarketingGbpLocation, models.MarketingAdsCampaign, models.MarketingAdsDaily,
                  models.MarketingAdBudget, models.TaskTicket, models.ConstructionProject, models.Lease,
                  models.LeaseRate, models.UwDeal):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id="co-greens", name="Greens Storage, LLC"))
        for u in PEOPLE:
            db.add(models.NexusEmployee(id=u["email"], first_name=u["email"].split("@")[0].title(), last_name="Test",
                                        work_email=u["email"], status="active", identity_type="internal",
                                        company="co-greens"))
        db.add(models.NexusEmployee(id="other", first_name="Olive", last_name="Other", work_email="olive@other.test",
                                    status="active", identity_type="internal", company="co-other"))
        for gid, mods, who in (("g-asset", "property-asset:viewer", [u["email"] for u in PEOPLE] + [GUEST["email"]]),
                               ("g-shift", "shifts:viewer", [PLANNER["email"]]),
                               ("g-mktg", "marketing:viewer", [MARKETER["email"]])):
            db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
            for em in who:
                db.add(models.NexusGroupMember(group_id=gid, email=em))
        db.add(_prop("tem", "Greens Storage Temecula", companyId="co-greens", entityCode="61000",
                     cubbyFacilityId="fac_TEM", workSiteIds=["ws-tem"]))
        db.add(_prop("bare", "Bare Land Parcel"))
        db.add(_prop("vault", "Hidden Hills Storage", private=True))
        db.add(models.PropertyAsset(id="truck", name="Ford F-150", asset_type="Vehicle",
                                    payload={"kind": "vehicle", "name": "Ford F-150"}))
        db.add(models.CubbyFacility(facility_id="fac_TEM", name="Greens Storage Temecula", enabled=True, data={}))
        db.add(models.CubbyFacility(facility_id="fac_ELS", name="Greens Storage Elsewhere", enabled=True, data={}))
        db.add(models.CubbyDailySnapshot(id="fac_TEM:2026-12-03", facility_id="fac_TEM", snapshot_date="2026-12-03",
                                         units_total=400, units_rented=300))
        db.add(models.CubbyDailySnapshot(id="fac_TEM:2026-12-04", facility_id="fac_TEM", snapshot_date="2026-12-04",
                                         units_total=480, units_rented=412, units_vacant=60, units_unavailable=8,
                                         past_due_tenants=9, past_due_cents=123456, rent_roll_cents=9876543))
        db.add(models.HrWorkSite(id="ws-tem", name="Temecula Office"))
        db.add(models.HrWorkSite(id="ws-hq", name="Head Office"))
        db.add(models.IrFund(id="deal-tem", name="Greens Temecula", intacct_entity="61000", property_asset_id="tem"))
        db.add(models.IrFund(id="deal-els", name="Greens Elsewhere", intacct_entity="62000"))   # a deal on no property
        db.commit()
        cache.module_grants.invalidate()
        self._models, L._site_models = L._site_models, (lambda: [])
        self._today, PV._local_today = PV._local_today, (lambda db, prop: DAY)

    def tearDown(self):
        L._site_models = self._models
        PV._local_today = self._today
        self.db.close()

    def _p(self, pid="tem"):
        return self.db.get(models.PropertyAsset, pid)

    def _punch(self, email, kind, hhmm, site="ws-tem", day=DAY, voided=0):
        self.db.add(models.TimePunch(id=f"{email}-{kind}-{hhmm}-{day}", employee_email=email, kind=kind,
                                     at=f"{day}T{hhmm}:00Z", local_date=day, work_site_id=site, voided=voided))

    def _shift(self, sid, email, start="08:00", end="16:00", jobsite="site-ws-tem", **kw):
        self.db.add(models.ScheduledShift(id=sid, employee_email=email, work_date=kw.pop("day", DAY),
                                          start_hhmm=start, end_hhmm=end, jobsite=jobsite, **kw))

    # ── Connected To ──────────────────────────────────────────────────────

    def test_connected_names_what_the_property_carries(self):
        c = PV.connected(self.db, SUPER, self._p())
        self.assertEqual(c["company"], {"id": "co-greens", "name": "Greens Storage, LLC"})
        self.assertEqual(c["entity"], {"code": "61000", "own": True})
        self.assertEqual(c["facility"], {"id": "fac_TEM", "name": "Greens Storage Temecula", "confirmed": True})
        self.assertEqual(c["workSites"], [{"id": "ws-tem", "name": "Temecula Office"}])
        self.assertEqual(c["deals"], [{"id": "deal-tem", "name": "Greens Temecula"}])

    def test_a_deal_is_named_only_to_investor_relations(self):
        self.assertIsNone(PV.connected(self.db, STAFF, self._p())["deals"])

    def test_a_property_with_nothing_connected_says_so_with_empties(self):
        c = PV.connected(self.db, SUPER, self._p("bare"))
        self.assertIsNone(c["company"])
        self.assertIsNone(c["entity"])
        self.assertIsNone(c["facility"])
        self.assertEqual(c["workSites"], [])
        v = PV.for_property(self.db, SUPER, self._p("bare"))
        self.assertIsNone(v["operations"])
        self.assertIsNone(v["onSite"])
        self.assertIsNone(v["tasks"])
        self.assertIsNone(v["marketing"])

    # ── Operations ────────────────────────────────────────────────────────

    def test_operations_is_the_newest_snapshot_and_counts_only(self):
        o = PV.operations(self.db, SUPERVISOR, "fac_TEM")
        self.assertEqual(o, {"facilityId": "fac_TEM", "name": "Greens Storage Temecula", "asOf": "2026-12-04",
                             "unitsTotal": 480, "unitsRented": 412, "unitsVacant": 60, "unitsUnavailable": 8,
                             "pastDueTenants": 9, "occupancyPct": 87})
        blob = json.dumps(o).lower()
        for word in ("cents", "rent", "dollar", "123456", "9876543"):
            if word == "rent":   # "unitsRented" is a count; no other rent word may ride along
                self.assertEqual(blob.count("rent"), 1)
            else:
                self.assertNotIn(word, blob)

    def test_operations_is_not_drawn_for_someone_outside_operations(self):
        self.assertIsNone(PV.operations(self.db, STAFF, "fac_TEM"))
        self.assertIsNone(PV.operations(self.db, SUPERVISOR, ""))
        self.assertIsNone(PV.operations(self.db, SUPERVISOR, "fac_GONE"))

    def test_operations_follows_the_facility_reach(self):
        self.db.add(models.OpsAccessRule(id="r1", subject_type="person", subject_id=SUPERVISOR["email"],
                                         facility_ids=["fac_ELS"], tenant_details=False))
        self.db.commit()
        self.assertIsNone(PV.operations(self.db, SUPERVISOR, "fac_TEM"))
        self.assertIsNotNone(PV.operations(self.db, SUPERVISOR, "fac_ELS"))
        self.assertIsNotNone(PV.operations(self.db, ADMIN, "fac_TEM"))

    def test_a_facility_with_no_snapshot_yet_reads_empty(self):
        o = PV.operations(self.db, ADMIN, "fac_ELS")
        self.assertEqual((o["asOf"], o["unitsTotal"], o["occupancyPct"]), ("", 0, None))

    # ── On Site Today ─────────────────────────────────────────────────────

    def test_on_site_lists_in_break_and_scheduled(self):
        self._punch(STAFF["email"], "in", "08:02")
        self._punch(SUPERVISOR["email"], "in", "07:55")
        self._punch(SUPERVISOR["email"], "break_start", "10:00")
        self._shift("s1", STAFF["email"])
        self._shift("s2", PLANNER["email"], start="12:00", end="20:00")
        self.db.commit()
        o = PV.on_site(self.db, MANAGER, self._p())
        self.assertEqual(o["date"], DAY)
        self.assertEqual(o["sites"], ["Temecula Office"])
        self.assertEqual([(r["email"], r["state"]) for r in o["people"]],
                         [(STAFF["email"], "in"), (SUPERVISOR["email"], "break"), (PLANNER["email"], "scheduled")])
        self.assertEqual((o["here"], o["scheduled"], o["more"]), (2, 2, 0))
        self.assertEqual(o["people"][0]["start"], "08:00")
        self.assertEqual(o["people"][1]["start"], "")

    def test_on_site_leaves_out_who_left_and_other_sites(self):
        self._punch(STAFF["email"], "in", "08:00")
        self._punch(STAFF["email"], "out", "12:00")                       # clocked out
        self._punch(SUPERVISOR["email"], "in", "08:00", site="ws-hq")     # another site
        self._punch(PLANNER["email"], "in", "08:00", voided=1)            # a voided punch
        self._punch(MARKETER["email"], "in", "08:00", day="2026-12-04")   # yesterday
        self._shift("s1", MANAGER["email"], weather_status="cancelled")
        self._shift("s2", ADMIN["email"], published=0)
        self._shift("s3", SUPER["email"], jobsite="site-ws-hq")
        self._shift("s4", MARKETER["email"], jobsite="project-9")
        self.db.commit()
        o = PV.on_site(self.db, MANAGER, self._p())
        self.assertEqual(o["people"], [])
        self.assertEqual((o["here"], o["scheduled"]), (0, 0))

    def test_a_shift_with_no_site_of_its_own_is_at_its_teams(self):
        self.db.add(models.ShiftGroup(id="team-tem", name="Temecula Crew", work_site_id="ws-tem"))
        self.db.add(models.ShiftGroup(id="team-hq", name="Head Office", work_site_id="ws-hq"))
        self._shift("s1", STAFF["email"], jobsite="", group_id="team-tem")
        self._shift("s2", PLANNER["email"], jobsite="", group_id="team-hq")
        self.db.commit()
        o = PV.on_site(self.db, MANAGER, self._p())
        self.assertEqual([r["email"] for r in o["people"]], [STAFF["email"]])

    def test_on_site_is_for_managers_and_the_shift_planner_grant(self):
        self._punch(STAFF["email"], "in", "08:00")
        self.db.commit()
        self.assertIsNotNone(PV.on_site(self.db, MANAGER, self._p()))
        self.assertIsNotNone(PV.on_site(self.db, PLANNER, self._p()))
        self.assertIsNone(PV.on_site(self.db, SUPERVISOR, self._p()))
        self.assertIsNone(PV.on_site(self.db, STAFF, self._p()))
        self.assertIsNone(PV.on_site(self.db, {**MANAGER, "external": True}, self._p()))
        self.assertIsNone(PV.on_site(self.db, MANAGER, self._p("bare")))   # no work site, nothing to say

    def test_on_site_keeps_the_company_wall(self):
        self._punch(STAFF["email"], "in", "08:00")
        self._punch("olive@other.test", "in", "08:05")
        self.db.commit()
        self.assertEqual(len(PV.on_site(self.db, SUPER, self._p())["people"]), 2)
        real = PV._company_scope
        PV._company_scope = lambda db, user: {"co-greens"}
        try:
            o = PV.on_site(self.db, MANAGER, self._p())
        finally:
            PV._company_scope = real
        self.assertEqual([r["email"] for r in o["people"]], [STAFF["email"]])

    def test_on_site_caps_the_list_and_counts_the_rest(self):
        for i in range(PV.MAX_PEOPLE + 3):
            em = f"crew{i:02d}@greensglobal.com"
            self.db.add(models.NexusEmployee(id=em, first_name=f"Crew{i:02d}", last_name="Test", work_email=em,
                                             status="active", identity_type="internal", company="co-greens"))
            self._punch(em, "in", "08:00")
        self.db.commit()
        o = PV.on_site(self.db, MANAGER, self._p())
        self.assertEqual((len(o["people"]), o["more"], o["here"]), (PV.MAX_PEOPLE, 3, PV.MAX_PEOPLE + 3))

    # ── Tasks ─────────────────────────────────────────────────────────────

    def _project(self, access="org", members=()):
        self.db.add(models.TaskProject(id="proj-tem", name="Temecula", access_level=access, member_emails=list(members),
                                       owner_email=ADMIN["email"]))
        self.db.add(models.NexusSetting(key="cubby_tasks", value=json.dumps({"on": True, "projects": {"fac_TEM": "proj-tem"}})))
        late = (date.fromisoformat(DAY) - timedelta(days=3)).isoformat()
        soon = (date.fromisoformat(DAY) + timedelta(days=3)).isoformat()
        for tid, title, due, extra in (("t1", "Replace gate keypad", late, {}), ("t2", "Walk the site", soon, {}),
                                       ("t3", "Order locks", "", {}), ("t4", "Sweep hallway", soon, {}),
                                       ("t5", "Done already", late, {"completed": True}),
                                       ("t6", "In the trash", late, {"deleted_at": "2026-12-01T00:00:00Z"}),
                                       ("t7", "A subtask", late, {"parent_task_id": "t1"})):
            self.db.add(models.Task(id=tid, title=title, project_id="proj-tem", due_on=due, access_level=access,
                                    owner_email=ADMIN["email"], created_by=ADMIN["email"], **extra))
        self.db.commit()

    def test_tasks_are_the_facilitys_project(self):
        self._project()
        t = PV.tasks(self.db, MANAGER, "fac_TEM")
        self.assertEqual((t["projectId"], t["projectName"], t["open"], t["overdue"]), ("proj-tem", "Temecula", 4, 1))
        self.assertEqual([i["id"] for i in t["items"]], ["t1", "t2", "t4"])
        self.assertTrue(t["items"][0]["overdue"])
        self.assertFalse(t["items"][1]["overdue"])

    def test_a_task_due_today_is_not_overdue_on_the_places_own_day(self):
        """01/01/2027: it was asked on the UTC day, which is tomorrow from late
        afternoon in California."""
        self._project()
        self.db.get(models.Task, "t2").due_on = DAY
        self.db.commit()
        for t in (PV.tasks(self.db, MANAGER, "fac_TEM"), PV.for_property(self.db, MANAGER, self._p())["tasks"]):
            self.assertEqual({i["id"]: i["overdue"] for i in t["items"]}["t2"], False)
            self.assertEqual(t["overdue"], 1)

    def test_tasks_are_none_with_no_project_or_for_a_guest(self):
        self.assertIsNone(PV.tasks(self.db, MANAGER, "fac_TEM"))     # nothing mapped
        self._project()
        self.assertIsNone(PV.tasks(self.db, MANAGER, "fac_ELS"))     # another facility has none
        self.assertIsNone(PV.tasks(self.db, GUEST, "fac_TEM"))

    def test_tasks_follow_the_projects_own_visibility(self):
        self._project(access="private", members=[PLANNER["email"]])
        self.assertIsNone(PV.tasks(self.db, STAFF, "fac_TEM"))
        self.assertEqual(PV.tasks(self.db, PLANNER, "fac_TEM")["open"], 4)
        self.assertEqual(PV.tasks(self.db, MANAGER, "fac_TEM")["open"], 4)

    # ── Marketing ─────────────────────────────────────────────────────────

    def _marketing(self):
        import place_links
        site = place_links.marketing_site(self.db, self._p())
        month = datetime.now(timezone.utc).strftime("%Y-%m")
        db = self.db
        db.add(models.MarketingGbpLocation(id="locations/1", title="Greens Storage Temecula", facility_name=site,
                                           review_count=212, avg_rating=4.76))
        db.add(models.MarketingGbpLocation(id="locations/2", title="Not a storage site", facility_name=site,
                                           review_count=3, avg_rating=2.0, excluded=True))
        db.add(models.MarketingAdsCampaign(id="1|10", customer_id="1", campaign_id="10", name="Search", status="ENABLED",
                                           facility_name=site))
        db.add(models.MarketingAdsCampaign(id="1|11", customer_id="1", campaign_id="11", name="Old", status="REMOVED",
                                           facility_name=site))
        db.add(models.MarketingAdsDaily(id="1|10|a", customer_id="1", campaign_id="10", date=f"{month}-01", cost=100.25))
        db.add(models.MarketingAdsDaily(id="1|10|b", customer_id="1", campaign_id="10", date=f"{month}-02", cost=50.5))
        db.add(models.MarketingAdsDaily(id="1|10|c", customer_id="1", campaign_id="10", date="2025-01-02", cost=999))
        db.add(models.MarketingAdsDaily(id="1|11|a", customer_id="1", campaign_id="11", date=f"{month}-01", cost=777))
        db.add(models.MarketingAdBudget(facility_name=site, monthly_budget=1200))
        db.commit()
        return site, month

    def test_marketing_reads_what_the_syncs_stored(self):
        site, month = self._marketing()
        m = PV.marketing(self.db, MARKETER, self._p())
        self.assertEqual(m["site"], site)
        self.assertEqual(m["listings"], [{"title": "Greens Storage Temecula", "rating": 4.8, "reviews": 212}])
        self.assertEqual(m["ads"], {"campaigns": 1, "month": month, "spend": 150.75, "budget": 1200.0})

    def test_marketing_with_nothing_connected_shows_no_figure(self):
        m = PV.marketing(self.db, ADMIN, self._p())
        self.assertEqual((m["listings"], m["ads"]), ([], None))

    def test_marketing_is_for_the_grant_and_administrators(self):
        self._marketing()
        self.assertIsNotNone(PV.marketing(self.db, ADMIN, self._p()))
        self.assertIsNone(PV.marketing(self.db, MANAGER, self._p()))
        self.assertIsNone(PV.marketing(self.db, STAFF, self._p()))
        self.assertIsNone(PV.marketing(self.db, ADMIN, self._p("bare")))

    # ── Underwriting ──────────────────────────────────────────────────────

    def test_a_propertys_deals_are_for_underwriting_and_never_a_figure(self):
        db = self.db
        db.add(models.NexusGroup(id="g-uw", name="g-uw", allowed_modules="underwriting:viewer"))
        for em in (MARKETER["email"], GUEST["email"]):
            db.add(models.NexusGroupMember(group_id="g-uw", email=em))
        deal = lambda did, name, **kw: models.UwDeal(id=did, name=name, kind=kw.pop("kind", "expansion"),   # noqa: E731
                                                     status=kw.pop("status", "screening"), **kw)
        db.add(deal("uw-1", "Temecula Phase Two", property_asset_id="tem", updated_at="2026-12-08T10:00:00"))
        db.add(deal("uw-2", "Temecula Refinance", kind="refinance", status="loi", facility_id="fac_TEM",
                    updated_at="2026-12-09T10:00:00"))                                   # tied to the facility it is
        db.add(deal("uw-3", "Temecula, Passed On", property_asset_id="tem", deleted_at="2026-12-01T10:00:00"))
        db.add(deal("uw-4", "Somewhere Else", property_asset_id="bare", facility_id="fac_ELS"))
        db.add(deal("uw-5", "Tied to Nothing"))                                          # no place: never matched by a blank
        db.commit()
        cache.module_grants.invalidate()
        got = PV.underwriting(db, MARKETER, self._p(), "fac_TEM")
        self.assertEqual(got, {"deals": [
            {"id": "uw-2", "name": "Temecula Refinance", "kind": "Refinance or Hold Review", "stage": "LOI Out"},
            {"id": "uw-1", "name": "Temecula Phase Two", "kind": "Expansion or Modification", "stage": "Screening"}]})
        self.assertEqual([d["id"] for d in PV.for_property(db, SUPER, self._p())["underwriting"]["deals"]], ["uw-2", "uw-1"])
        # Without Underwriting it is not drawn - whatever else the person holds - and never for an outside guest.
        for who in (STAFF, SUPERVISOR, PLANNER, GUEST):
            self.assertIsNone(PV.underwriting(db, who, self._p(), "fac_TEM"), who["email"])
        self.assertIsNone(PV.for_property(db, STAFF, self._p())["underwriting"])
        # A property no deal is about draws nothing, and a property with no facility never matches the unplaced deal.
        self.assertIsNone(PV.underwriting(db, SUPER, self._p("vault"), ""))
        self.assertEqual([d["id"] for d in PV.underwriting(db, SUPER, self._p("bare"), "")["deals"]], ["uw-4"])

    # ── One read, and its route ───────────────────────────────────────────

    def test_one_person_gets_only_their_own_sections(self):
        self._punch(SUPERVISOR["email"], "in", "08:00")
        self._marketing()
        self._project()
        v = PV.for_property(self.db, STAFF, self._p())
        self.assertIsNone(v["operations"])
        self.assertIsNone(v["onSite"])
        self.assertIsNone(v["marketing"])
        self.assertIsNone(v["connected"]["deals"])
        self.assertEqual(v["tasks"]["open"], 4)          # an organization-wide project is anyone's to read
        self.assertEqual(v["connected"]["facility"]["id"], "fac_TEM")
        full = PV.for_property(self.db, SUPER, self._p())
        for key in ("operations", "onSite", "tasks", "marketing"):
            self.assertIsNotNone(full[key], key)

    def _client(self, user):
        app = FastAPI()
        app.include_router(PC.place_router)
        app.dependency_overrides[get_current_user] = lambda: dict(user)
        return TestClient(app)

    def test_the_route_answers_for_a_property_the_caller_may_open(self):
        r = self._client(STAFF).get("/property-assets/tem/place")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(set(r.json()), {"connected", "operations", "onSite", "tasks", "marketing", "underwriting"})
        self.assertEqual(self._client(SUPER).get("/property-assets/tem/place").json()["operations"]["unitsRented"], 412)

    def test_the_route_never_names_what_the_caller_cannot_open(self):
        for pid in ("vault", "truck", "nope"):
            self.assertEqual(self._client(STAFF).get(f"/property-assets/{pid}/place").status_code, 404, pid)
        stranger = {"email": "nobody@greensglobal.com", "role": "employee", "level": 1}
        self.assertIn(self._client(stranger).get("/property-assets/tem/place").status_code, (401, 403, 404))

    # ── From Operations: a facility's place ───────────────────────────────

    def _work(self):
        db = self.db
        for tid, status, who, pri, co in (("k1", "open", "", "urgent", "co-greens"), ("k2", "in_progress", STAFF["email"], "medium", "co-greens"),
                                          ("k3", "resolved", "", "high", "co-greens"), ("k4", "open", "", "low", "co-other")):
            db.add(models.TaskTicket(id=tid, code=tid, subject=f"Ticket {tid}", status=status, assignee_email=who, priority=pri,
                                     company_id=co, property_asset_id="tem", requester_email=STAFF["email"]))
        db.add(models.TaskTicket(id="k9", code="k9", subject="Somewhere else", status="open", property_asset_id="bare"))
        for jid, name, status, extra in (("j1", "Roof Replacement", "active", {}), ("j2", "Gate Upgrade", "on_hold", {}),
                                         ("j3", "Finished Paving", "complete", {}),
                                         ("j4", "In the Trash", "active", {"deleted_at": "2026-12-01T00:00:00Z"})):
            db.add(models.ConstructionProject(id=jid, name=name, status=status, property_id="tem", company_id="co-greens",
                                              manager_emails=[], worker_emails=[PLANNER["email"]] if jid == "j1" else [], **extra))
        db.commit()

    def test_a_facility_names_its_property_and_counts_its_work(self):
        self._work()
        self._project()
        self._punch(STAFF["email"], "in", "08:00")
        self.db.commit()
        v = PV.for_facility(self.db, SUPER, "fac_TEM")
        self.assertEqual(v["property"], {"id": "tem", "name": "Greens Storage Temecula"})
        self.assertEqual(v["tickets"], {"open": 3, "unassigned": 2, "urgent": 1})
        self.assertEqual((v["jobs"]["open"], [j["name"] for j in v["jobs"]["items"]]), (2, ["Gate Upgrade", "Roof Replacement"]))
        self.assertEqual(v["tasks"]["open"], 4)
        self.assertEqual(v["onSite"]["here"], 1)

    def test_tickets_keep_the_company_wall(self):
        self._work()
        real = PV._company_scope
        PV._company_scope = lambda db, user: {"co-greens"}
        try:
            t = PV.tickets(self.db, MANAGER, self._p())
        finally:
            PV._company_scope = real
        self.assertEqual(t, {"open": 2, "unassigned": 1, "urgent": 1})

    def test_a_property_is_a_link_only_for_asset_management(self):
        self._work()
        lead = {"email": "ops.only@greensglobal.com", "role": "supervisor", "level": 2}   # Operations, no Asset Management
        v = PV.for_facility(self.db, lead, "fac_TEM")
        self.assertIsNone(v["property"])
        self.assertIsNone(v["tickets"])
        self.assertEqual(v["jobs"], {"open": 0, "items": []})     # not on a job, not a manager
        self.assertIsNone(v["onSite"])
        self.assertEqual(PV.for_facility(self.db, SUPERVISOR, "fac_TEM")["property"]["id"], "tem")

    def test_jobs_follow_constructions_own_rule(self):
        self._work()
        self.assertEqual([j["id"] for j in PV.jobs(self.db, PLANNER, self._p())["items"]], ["j1"])   # on that job's crew
        self.assertEqual(PV.jobs(self.db, MANAGER, self._p())["open"], 2)
        self.assertIsNone(PV.jobs(self.db, GUEST, self._p()))
        self.assertIsNone(PV.jobs(self.db, MANAGER, None))

    def test_a_private_property_is_never_named_from_operations(self):
        p = self._p("vault")
        p.payload = {**p.payload, "cubbyFacilityId": "fac_ELS"}
        self.db.add(models.TaskTicket(id="kv", code="kv", subject="Hidden", status="open", property_asset_id="vault"))
        self.db.commit()
        v = PV.for_facility(self.db, MANAGER, "fac_ELS")     # a manager with Asset Management, not an officer
        self.assertEqual((v["property"], v["tickets"], v["jobs"], v["onSite"]), (None, None, None, None))
        self.assertEqual(PV.for_facility(self.db, SUPER, "fac_ELS")["property"]["id"], "vault")

    def test_a_facility_outside_the_reach_is_left_out(self):
        self.db.add(models.OpsAccessRule(id="r1", subject_type="person", subject_id=SUPERVISOR["email"],
                                         facility_ids=["fac_ELS"], tenant_details=False))
        self.db.commit()
        self.assertIsNone(PV.for_facility(self.db, SUPERVISOR, "fac_TEM"))
        self.assertIsNone(PV.for_facility(self.db, STAFF, "fac_TEM"))          # not in Operations at all
        self.assertIsNone(PV.for_facility(self.db, ADMIN, "fac_GONE"))
        rows = PV.for_facilities(self.db, SUPERVISOR, ["fac_TEM", "fac_ELS", "fac_ELS", "", "fac_GONE"])
        self.assertEqual([r["facilityId"] for r in rows], ["fac_ELS"])

    def test_the_operations_route(self):
        self._work()
        app = FastAPI()
        app.include_router(PC.ops_place_router)
        app.dependency_overrides[get_current_user] = lambda: dict(SUPERVISOR)
        r = TestClient(app).get("/facility-ops/places", params={"ids": "fac_TEM,fac_ELS"})
        self.assertEqual(r.status_code, 200, r.text)
        places = r.json()["places"]
        self.assertEqual([x["facilityId"] for x in places], ["fac_TEM", "fac_ELS"])
        self.assertEqual(places[0]["property"]["name"], "Greens Storage Temecula")
        self.assertIsNone(places[1]["property"])
        app.dependency_overrides[get_current_user] = lambda: dict(STAFF)
        self.assertIn(TestClient(app).get("/facility-ops/places", params={"ids": "fac_TEM"}).status_code, (401, 403))

    # ── The place index, and a lease's property ───────────────────────────

    def test_the_index_maps_each_connection_to_its_property(self):
        import place_links
        site = place_links.marketing_site(self.db, self._p())
        ix = PV.index(self.db, SUPER)
        self.assertEqual([p["id"] for p in ix["properties"]], ["bare", "tem", "vault"])     # by name; never the truck
        self.assertEqual(ix["byFacility"], {"fac_TEM": "tem"})
        self.assertEqual(ix["byWorkSite"], {"ws-tem": "tem"})
        self.assertEqual(ix["byMarketingSite"], {site: "tem"})
        self.assertEqual(ix["byEntity"], {"61000": "tem"})

    def test_the_index_never_points_at_a_property_the_caller_cannot_open(self):
        p = self._p("vault")
        p.payload = {**p.payload, "cubbyFacilityId": "fac_ELS", "workSiteIds": ["ws-hq"], "entityCode": "62000"}
        self.db.commit()
        ix = PV.index(self.db, MANAGER)
        self.assertEqual([x["id"] for x in ix["properties"]], ["bare", "tem"])
        self.assertNotIn("fac_ELS", ix["byFacility"])
        self.assertNotIn("ws-hq", ix["byWorkSite"])
        self.assertNotIn("62000", ix["byEntity"])
        self.assertEqual(PV.index(self.db, SUPER)["byFacility"]["fac_ELS"], "vault")

    def test_an_entity_two_places_share_is_not_a_link(self):
        p = self._p("bare")
        p.payload = {**p.payload, "entityCode": "61000"}
        self.db.commit()
        self.assertEqual(PV.index(self.db, SUPER)["byEntity"], {})
        # ... and never because the other place is one the caller cannot see
        p.payload = {k: v for k, v in p.payload.items() if k != "entityCode"}
        v = self._p("vault")
        v.payload = {**v.payload, "entityCode": "61000"}
        self.db.commit()
        self.assertEqual(PV.index(self.db, MANAGER)["byEntity"], {})

    def test_the_index_route_carries_asset_managements_gate(self):
        app = FastAPI()
        app.include_router(PC.place_router)
        app.dependency_overrides[get_current_user] = lambda: dict(STAFF)
        self.assertEqual(TestClient(app).get("/property-assets/place-index").json()["byFacility"], {"fac_TEM": "tem"})
        app.dependency_overrides[get_current_user] = lambda: {"email": "nobody@greensglobal.com", "role": "employee", "level": 1}
        self.assertEqual(TestClient(app).get("/property-assets/place-index").status_code, 403)

    def test_a_leases_property_is_the_one_picked_else_the_one_on_its_books(self):
        import place_links
        lease = models.Lease(id="l1", property_name="41605 Elm - Ste 100", entity_code="61000")
        self.assertEqual([getattr(x, "id", x) for x in place_links.property_for_lease(self.db, lease)], ["tem", "entity"])
        lease.property_asset_id = "bare"
        self.assertEqual([getattr(x, "id", x) for x in place_links.property_for_lease(self.db, lease)], ["bare", "confirmed"])
        lease.property_asset_id = "gone"
        self.assertEqual(place_links.property_for_lease(self.db, lease), (None, ""))
        self.assertEqual(place_links.property_for_lease(self.db, models.Lease(id="l2", property_name="x", entity_code="99999")), (None, ""))
        self.assertEqual(place_links.property_for_lease(self.db, None), (None, ""))

    def test_saving_a_lease_checks_the_property_picked(self):
        from fastapi import HTTPException
        from routers import leasing
        base = {"property_name": "Ste 100", "entity_code": "61000", "tenant_name": "Acme", "status": "active"}
        out = leasing._save_lease(None, {**base, "property_asset_id": "tem"}, None, MANAGER)
        self.assertEqual(out["propertyAssetId"], "tem")
        with self.assertRaises(HTTPException) as bad:
            leasing._save_lease(out["id"], {**base, "property_asset_id": "vault"}, None, MANAGER)   # private to a manager
        self.assertEqual(bad.exception.status_code, 400)
        kept = leasing._save_lease(out["id"], dict(base), None, MANAGER)        # an older screen sends no key
        self.assertEqual(kept["propertyAssetId"], "tem")
        again = leasing._save_lease(out["id"], {**base, "property_asset_id": "tem", "notes": "same pick"}, None, STAFF)
        self.assertEqual(again["propertyAssetId"], "tem")                       # already on the lease: not re-checked
        cleared = leasing._save_lease(out["id"], {**base, "property_asset_id": ""}, None, MANAGER)
        self.assertEqual(cleared["propertyAssetId"], "")


    def test_many_facilities_are_read_once_and_say_the_same(self):
        """12/27/2026: twelve facilities asked the database 228 times. The
        answer is what one facility at a time gives, and the number of
        statements does not grow with the number of facilities."""
        from sqlalchemy import event
        db = self.db
        fids = [f"fac_{i:02d}" for i in range(12)]
        for i, fid in enumerate(fids):
            db.add(models.CubbyFacility(facility_id=fid, name=f"Greens Storage {i:02d}", enabled=True, data={}))
            db.add(models.HrWorkSite(id=f"ws-{i:02d}", name=f"Office {i:02d}"))
            if i != 11:                                                       # one facility nobody connected
                db.add(_prop(f"p{i:02d}", f"Store {i:02d}", companyId="co-greens", cubbyFacilityId=fid, workSiteIds=[f"ws-{i:02d}"],
                             private=(i == 10)))
            db.add(models.PropertyAsset(id=f"k{i:02d}", name=f"Parcel {i:02d}", asset_type="Self-Storage", parent_id=f"p{i:02d}",
                                        payload={"kind": "property"}))
            db.add(models.TaskTicket(id=f"t{i:02d}", subject="Gate", property_asset_id=f"{'k' if i % 2 else 'p'}{i:02d}", status="new",
                                     company_id="co-greens", priority="urgent" if i % 3 else "low"))
            db.add(models.ConstructionProject(id=f"j{i:02d}", name=f"Job {i:02d}", property_id=f"p{i:02d}", company_id="co-greens",
                                              deleted_at=""))
            db.add(models.TaskProject(id=f"proj{i:02d}", name=f"Ops {i:02d}", access_level="org", owner_email=ADMIN["email"], member_emails=[]))
            db.add(models.Task(id=f"task{i:02d}", title="Walk the site", project_id=f"proj{i:02d}", due_on="2026-01-01", access_level="org",
                               owner_email=ADMIN["email"], created_by=ADMIN["email"]))
        db.add(models.NexusSetting(key="cubby_tasks", value=json.dumps({"on": True, "projects": {f: f"proj{f[-2:]}" for f in fids}})))
        self._punch(STAFF["email"], "in", "08:00", site="ws-03")
        self._shift("s1", PLANNER["email"], jobsite="site-ws-04")
        db.add(models.OpsAccessRule(id="r1", subject_type="person", subject_id=SUPERVISOR["email"], facility_ids=fids[:3], tenant_details=False))
        db.commit()

        def asked(user, ids):
            db.expire_all()
            db.expunge_all()
            db.info.clear()
            cache.module_grants.invalidate()
            n = []
            count = lambda *a: n.append(1)                                     # noqa: E731
            event.listen(database.engine, "before_cursor_execute", count)
            try:
                out = PV.for_facilities(db, user, ids)
            finally:
                event.remove(database.engine, "before_cursor_execute", count)
            return out, len(n)

        for user in (SUPER, ADMIN, MANAGER, SUPERVISOR):
            many, statements = asked(user, [*fids, "fac_GONE", "", fids[0]])
            single = [PV.for_facility(db, user, f) for f in fids]
            self.assertEqual(many, [r for r in single if r is not None], user["email"])
            _one, few = asked(user, [fids[2], fids[3], fids[11]])
            self.assertLessEqual(statements, few + 2, user["email"])
            self.assertLess(statements, 25, user["email"])
        rows = {r["facilityId"]: r for r in asked(MANAGER, fids)[0]}
        self.assertEqual(len(rows), 12)
        self.assertIsNone(rows["fac_10"]["property"])                          # private: never named to a manager
        self.assertIsNone(rows["fac_11"]["property"])
        self.assertEqual(rows["fac_03"]["tickets"], {"open": 1, "unassigned": 1, "urgent": 0})
        self.assertEqual([p["email"] for p in rows["fac_03"]["onSite"]["people"]], [STAFF["email"]])
        self.assertEqual([p["email"] for p in rows["fac_04"]["onSite"]["people"]], [PLANNER["email"]])
        self.assertEqual((rows["fac_05"]["jobs"]["open"], rows["fac_05"]["tasks"]["open"]), (1, 1))
        self.assertEqual(sorted(r["facilityId"] for r in asked(SUPERVISOR, fids)[0]), fids[:3])


if __name__ == "__main__":
    unittest.main()
