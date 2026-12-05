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
  * the route answers 404 for a private property, a vehicle and a stranger.

Throwaway sqlite file, no network. Run: python -m pytest test_place_view.py -q
"""
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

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
                  models.MarketingAdBudget):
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
                             "pastDueTenants": 9, "occupancyPct": 86})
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
        late = (datetime.now(timezone.utc).date() - timedelta(days=3)).isoformat()
        soon = (datetime.now(timezone.utc).date() + timedelta(days=3)).isoformat()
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
        self.assertEqual(set(r.json()), {"connected", "operations", "onSite", "tasks", "marketing"})
        self.assertEqual(self._client(SUPER).get("/property-assets/tem/place").json()["operations"]["unitsRented"], 412)

    def test_the_route_never_names_what_the_caller_cannot_open(self):
        for pid in ("vault", "truck", "nope"):
            self.assertEqual(self._client(STAFF).get(f"/property-assets/{pid}/place").status_code, 404, pid)
        stranger = {"email": "nobody@greensglobal.com", "role": "employee", "level": 1}
        self.assertIn(self._client(stranger).get("/property-assets/tem/place").status_code, (401, 403, 404))


if __name__ == "__main__":
    unittest.main()
