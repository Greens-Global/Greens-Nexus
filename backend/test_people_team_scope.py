"""Managers see their own team in People (Pranshu, 10/06).

The MANAGER tier holding the People grant sees only the people below them in
the reporting line - direct reports, their reports, all the way
down - in People (list + Overview / Assets / Work Mode / Access / Work Logs,
read only) and Time. Never pay, not even with the Compensation grant. Every
other /hr route answers 403 (an allowlist, so a People route added later is
closed until someone lists it); someone outside the team answers 404.

    python -m unittest test_people_team_scope -v
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import timeclock  # noqa: E402
from routers import hr as HR  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
VAL = "valinda" + D            # manager tier + People grant
MID = "mia.mid" + D            # reports to Valinda
LOW = "leo.low" + D            # reports to Mia - two levels down
OUT = "olga.out" + D           # reports to someone else
PEER = "pat.peer" + D          # supervisor tier + People grant: unchanged
CO = "co-team-test"


def _keys(o):
    if isinstance(o, dict):
        return set(o) | set().union(*(_keys(v) for v in o.values())) if o else set()
    if isinstance(o, list):
        return set().union(*(_keys(v) for v in o)) if o else set()
    return set()


class TeamScopeTests(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        db = database.SessionLocal()
        for m in (models.NexusEmployee, models.NexusGroup, models.NexusGroupMember, models.NexusAccessScope, models.HrDocument,
                  models.NexusRole, models.HrEntity, models.PayrollRate, models.TimePunch):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=CO, name="Team Test Co"))
        for i, (em, mgr) in enumerate(((VAL, ""), (MID, VAL), (LOW, MID), (OUT, PEER), (PEER, ""))):
            db.add(models.NexusEmployee(
                id=f"e{i}", first_name=em.split("@")[0], last_name="T", work_email=em, manager_email=mgr,
                company=CO, status="active", deleted_at="",
                contractor={"rate": 55, "rate_type": "hourly", "currency": "USD", "contract_end": "2027-01-01"},
                compliance={"visa": "H1B", "expiryDate": "2027-01-01"}, personal={"dob": "1990-01-01"},
                compensation={"base": 5200, "currency": "USD", "payBasis": "salary", "frequency": "monthly",
                              "benefits": [{"type": "health", "plan": "Gold", "deduction": 120}]},
                bank=[{"bankName": "Chase", "holder": em, "number": "000123456789", "routingOrIfsc": "021000021"}],
                # Leo's Backup Manager is someone else: by default it would be his
                # manager's manager, Valinda, who would then have a manager's
                # rights over him (Neil, Oct 13 - see test_default_backup_*).
                backup_manager_email=("cover" + D) if em == LOW else ""))
        for i, em in enumerate((MID, LOW)):
            for kind in ("paystub", "id_proof"):
                db.add(models.HrDocument(id=f"d-{kind}-{i}", employee_id=f"e{1 + i}", kind=kind, file_name=f"{kind}.pdf",
                                         storage_path=f"p/{kind}-{i}.pdf", size_bytes=1, uploaded_by="hr", created_at="2026-09-30T00:00:00"))
        db.add(models.NexusRole(email=VAL, role="manager", display_name="Valinda"))
        db.add(models.NexusRole(email=PEER, role="supervisor", display_name="Pat"))
        db.add(models.NexusGroup(id="g-hr", name="People Editors", allowed_modules="hr:editor,hr_comp:editor"))
        for em in (VAL, PEER):
            db.add(models.NexusGroupMember(group_id="g-hr", email=em))
        for em in (MID, LOW, OUT):
            db.add(models.PayrollRate(employee_email=em, pay_type="hourly", currency="USD", hourly_rate=30,
                                      full_day_hours=8, overtime_rule="federal"))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        auth._role_cache.clear()   # tiers are cached per email
        self.ids = {em: f"e{i}" for i, em in enumerate((VAL, MID, LOW, OUT, PEER))}

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def _get(self, path, who=VAL):
        os.environ["NEXUS_DEV_EMAIL"] = who
        return self.client.get(path)

    # ── who is on the team ─────────────────────────────────────────────────
    def test_the_team_is_the_whole_chain_below_and_nobody_else(self):
        db = database.SessionLocal()
        try:
            scope = auth.hr_scope({"email": VAL, "level": 3}, db)
        finally:
            db.close()
        self.assertTrue(auth.is_team_scope(scope))
        self.assertEqual(set(scope.emails), {MID, LOW})       # Leo is two levels down
        self.assertEqual(len(scope), 0)                        # no companies: company checks fail closed

    def test_a_loop_in_the_reporting_line_does_not_hang(self):
        db = database.SessionLocal()
        try:
            db.query(models.NexusEmployee).filter_by(work_email=VAL).update({"manager_email": LOW})
            db.commit()
            self.assertEqual(auth.team_emails(db, VAL), {MID, LOW})
        finally:
            db.close()

    # ── People ─────────────────────────────────────────────────────────────
    def test_the_people_list_is_the_team_with_no_pay_or_compliance(self):
        r = self._get("/hr/employees")
        self.assertEqual(r.status_code, 200, r.text)
        rows = r.json()
        self.assertEqual({x["workEmail"] for x in rows}, {MID, LOW})
        for x in rows:
            self.assertEqual(x["compliance"], {})
            self.assertNotIn("rate", x["contractor"])
            self.assertEqual(x["contractor"]["contract_end"], "2027-01-01")
            # Of the personal record only the emergency contact (Neil, 12/29/2026,
            # replacing the 10/06/2026 "Overview stays whole") - none on file here.
            self.assertEqual(x["personal"], {})
            self.assertEqual((x["personalEmail"], x["notes"]), ("", ""))

    def test_the_five_profile_tabs_open_for_the_team(self):
        eid = self.ids[LOW]
        for path in (f"/hr/employees/{eid}/assets", f"/hr/employees/{eid}/geofence",
                     f"/hr/employees/{eid}/bod", f"/hr/employees/{eid}/access"):
            self.assertEqual(self._get(path).status_code, 200, path)

    def test_someone_outside_the_team_is_not_found(self):
        eid = self.ids[OUT]
        for path in (f"/hr/employees/{eid}/assets", f"/hr/employees/{eid}/geofence",
                     f"/hr/employees/{eid}/bod", f"/hr/employees/{eid}/access"):
            self.assertEqual(self._get(path).status_code, 404, path)

    def test_everything_else_in_people_is_closed(self):
        eid = self.ids[MID]
        for method, path in (("GET", f"/hr/employees/{eid}/documents"), ("PUT", f"/hr/employees/{eid}/compensation"),
                             ("POST", f"/hr/employees/{eid}/paystubs"), ("GET", f"/hr/employees/{eid}/interviews"),
                             ("GET", "/hr/leave"), ("GET", "/hr/requests"), ("GET", "/hr/checklists/board"),
                             ("GET", "/hr/holiday-policies"),
                             ("PATCH", f"/hr/employees/{eid}"), ("POST", "/hr/employees"),
                             ("PUT", f"/hr/employees/{eid}/geofence"), ("POST", "/hr/employees/sync-m365")):
            os.environ["NEXUS_DEV_EMAIL"] = VAL
            r = self.client.request(method, path, json={})
            self.assertEqual(r.status_code, 403, f"{method} {path}: {r.status_code}")

    # ── Hiring in full (Pranshu, 12/08/2026) ───────────────────────────────
    def _event(self, eid, kind, **kw):
        db = database.SessionLocal()
        db.query(models.HrLifeEvent).filter_by(id=eid).delete()
        db.add(models.HrLifeEvent(id=eid, kind=kind, status="review", entity_id=CO, subject_name="X",
                                  created_by=PEER, created_at="2026-12-01T00:00:00", updated_at="2026-12-01T00:00:00", **kw))
        db.commit()
        db.close()

    def test_a_manager_works_hiring_in_full(self):
        db = database.SessionLocal()
        db.query(models.HrCandidate).delete()
        db.add(models.HrCandidate(id="cand-h", first_name="Hana", last_name="Hire", email="hana@x.com", role_title="Analyst",
                                  stage="applied", company=CO, created_by=PEER, created_at="2026-12-01T00:00:00"))
        db.commit()
        db.close()
        r = self._get("/hr/candidates")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("cand-h", [c["id"] for c in r.json()])               # not only their team: Hiring is company-wide
        self.assertEqual(self._get("/hiring/openings").status_code, 200)
        self.assertEqual(self._get("/hr/interview-templates").status_code, 200)
        self.assertEqual(self._get("/hr/life-events?candidate_id=cand-h").status_code, 200)

    def test_hiring_never_opens_an_employees_promotion_or_separation(self):
        self._event("ev-promo", "promotion", employee_id=self.ids[MID])
        self.assertEqual(self._get("/hr/life-events/ev-promo/review").status_code, 404)
        self.assertEqual(self._get(f"/hr/life-events?employee_id={self.ids[MID]}").status_code, 403)
        self._event("ev-offer", "offer", candidate_id="cand-h")
        self.assertEqual(self._get("/hr/life-events/ev-offer/review").status_code, 200)
        self.assertEqual(self._get("/hr/life-events/ev-promo/review", who=PEER).status_code, 200)   # HR unchanged

    def test_hiring_routes_are_only_hiring(self):
        hiring = {(m, r.path) for r in main.app.routes for m in (getattr(r, "methods", None) or ())
                  if auth.is_hiring_route(r.path, r.path) and r.path.startswith("/hr")}
        self.assertTrue(hiring)
        self.assertFalse({p for _m, p in hiring if "/employees/" in p or "offboarding" in p})

    def test_every_allowlisted_route_exists(self):
        real = {(m, r.path) for r in main.app.routes for m in (getattr(r, "methods", None) or ())}
        self.assertEqual(set(auth.TEAM_ALLOWED_HR_ROUTES) - real, set())

    def test_only_their_teams_companies_are_listed(self):
        self.assertEqual([e["id"] for e in self._get("/hr/entities").json()], [CO])

    def test_a_supervisor_with_people_is_unchanged(self):
        r = self._get("/hr/employees", who=PEER)
        self.assertEqual(len(r.json()), 5)
        self.assertEqual(self._get(f"/hr/employees/{self.ids[OUT]}/compensation", who=PEER).status_code, 200)

    def test_administrators_reach_their_company_super_administrators_every_company(self):
        # An Administrator: every company with the walls off, their own once armed (11/11/2026).
        from unittest import mock
        db = database.SessionLocal()
        try:
            self.assertIsNone(auth.hr_scope({"email": VAL, "level": 4}, db))
            with mock.patch.object(auth, "_company_walls_on", lambda _db: True):
                self.assertEqual(auth.hr_scope({"email": VAL, "level": 4}, db), {CO})
            self.assertIsNone(auth.hr_scope({"email": VAL, "level": 5}, db))
        finally:
            db.close()

    def test_a_manager_without_people_still_cannot_open_it(self):
        db = database.SessionLocal()
        db.query(models.NexusGroupMember).filter_by(email=VAL).delete()
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        self.assertEqual(self._get("/hr/employees").status_code, 403)

    def test_a_manager_can_still_open_their_own_checklist_steps(self):
        self.assertEqual(self._get("/hr/checklists/mine").status_code, 200)
        self.assertEqual(self._get("/hr/checklists/meta").status_code, 200)

    # ── Pay & Benefits (Oct 7): read only, DIRECT reports only, no bank ─────
    def test_a_manager_reads_a_direct_reports_pay_without_bank_details(self):
        r = self._get(f"/hr/employees/{self.ids[MID]}/compensation")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["compensation"]["base"], 5200)
        self.assertEqual(body["compensation"]["benefits"][0]["plan"], "Gold")
        self.assertEqual(body["bank"], [])
        self.assertTrue(body["readOnly"])
        self.assertEqual(self._get(f"/hr/employees/{self.ids[MID]}/paystubs").status_code, 200)

    def test_pay_stops_at_direct_reports(self):
        for who in (LOW, OUT):   # two levels down (seen in People) / not on the team
            for path in (f"/hr/employees/{self.ids[who]}/compensation", f"/hr/employees/{self.ids[who]}/paystubs"):
                self.assertEqual(self._get(path).status_code, 404, path)

    def test_default_backup_opens_pay_like_a_direct_report(self):
        # With no backup set, Leo's backup is Valinda (his manager's manager) -
        # the same rights as his manager, pay included (Neil, Oct 13).
        db = database.SessionLocal()
        db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == LOW).update({"backup_manager_email": ""})
        db.commit()
        db.close()
        self.assertEqual(self._get(f"/hr/employees/{self.ids[LOW]}/compensation").status_code, 200)
        self.assertEqual(self._get(f"/hr/employees/{self.ids[OUT]}/compensation").status_code, 404)

    def test_a_manager_cannot_change_pay(self):
        os.environ["NEXUS_DEV_EMAIL"] = VAL
        self.assertEqual(self.client.put(f"/hr/employees/{self.ids[MID]}/compensation", json={}).status_code, 403)

    def test_a_manager_opens_only_a_direct_reports_paystub(self):
        from unittest import mock

        class _Signed:
            is_success = True
            def json(self):
                return {"signedURL": "/object/sign/x?token=t"}
        with mock.patch("routers.hr.httpx.post", return_value=_Signed()),                 mock.patch("routers.hr._storage_headers", return_value={}):
            self.assertEqual(self._get("/hr/documents/d-paystub-0/url").status_code, 200)    # Mia - direct
            self.assertEqual(self._get("/hr/documents/d-id_proof-0/url").status_code, 404)   # not a paystub
            self.assertEqual(self._get("/hr/documents/d-paystub-1/url").status_code, 404)    # Leo - not direct

    def test_hr_still_sees_bank_details(self):
        r = self._get(f"/hr/employees/{self.ids[OUT]}/compensation", who=PEER)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["bank"][0]["bankName"], "Chase")
        self.assertNotIn("readOnly", r.json())

    # ── Time ───────────────────────────────────────────────────────────────
    def test_time_covers_the_team(self):
        db = database.SessionLocal()
        try:
            vis = timeclock._visible_emails(db, {"email": VAL, "level": 3})
        finally:
            db.close()
        self.assertEqual(vis, {VAL, MID, LOW})

    def test_payroll_timecards_show_hours_but_never_pay(self):
        r = self._get(f"/timeclock/payroll?email={LOW}&start=2026-09-20&end=2026-10-03")
        self.assertEqual(r.status_code, 200, r.text)
        card = r.json()
        self.assertTrue(card["payHidden"])
        self.assertEqual(_keys(card) & timeclock.PAY_KEYS, set())
        self.assertIn("workedMin", _keys(card))
        self.assertEqual(self._get(f"/timeclock/payroll?email={OUT}&start=2026-09-20&end=2026-10-03").status_code, 403)

    def test_team_hours_and_by_location_carry_no_pay(self):
        for path in ("/timeclock/team?start=2026-09-20&end=2026-10-03",
                     "/timeclock/billable-by-location?start=2026-09-20&end=2026-10-03"):
            r = self._get(path)
            self.assertEqual(r.status_code, 200, path)
            self.assertEqual(_keys(r.json()) & timeclock.PAY_KEYS, set(), path)

    def test_payroll_files_and_rates_are_refused(self):
        for path in ("/timeclock/export.csv?start=2026-09-20&end=2026-10-03",
                     "/timeclock/export.iif?start=2026-09-20&end=2026-10-03",
                     "/timeclock/export-intacct.csv?start=2026-09-20&end=2026-10-03",
                     f"/timeclock/payroll/rate?email={MID}"):
            self.assertEqual(self._get(path).status_code, 403, path)

    def test_the_compensation_grant_never_opens_pay(self):
        db = database.SessionLocal()
        try:
            # Both hold People + Compensation (hr_comp) - only the supervisor gets pay.
            self.assertFalse(HR._has_comp({"email": VAL, "level": 3}, db))
            self.assertTrue(HR._has_comp({"email": PEER, "level": 2}, db))
        finally:
            db.close()

    # ── a backup manager stands in for the manager ───────────────────────────
    # Pranshu, 12/09/2026: "the backup manager should have the same People
    # module access as the managers have ... and can see only the people whom
    # they are backup manager of." Amy has no Manager tier and no People grant
    # of her own - she backs up Mia, whose manager (Valinda) has People.
    AMY = "amy.area" + D

    def _amy_backs_up(self, who):
        db = database.SessionLocal()
        if not db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == self.AMY).first():
            db.add(models.NexusEmployee(id="e-amy", first_name="amy", last_name="T", work_email=self.AMY, manager_email="",
                                        company=CO, status="active", deleted_at=""))
        db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == who).update({"backup_manager_email": self.AMY})
        db.commit()
        db.close()
        auth._role_cache.clear()
        auth._stand_in_cache.clear()

    def test_a_backup_manager_gets_the_managers_people_view_over_those_they_back_up(self):
        self._amy_backs_up(MID)
        me = self._get("/roles/me", self.AMY).json()
        self.assertTrue(me["hr_team"])
        self.assertEqual(me["stand_in_grants"], {"hr": "editor"})            # Valinda's own level, borrowed
        people = self._get("/hr/employees", self.AMY)
        self.assertEqual(people.status_code, 200, people.text)
        self.assertEqual({p["workEmail"] for p in people.json()}, {MID})     # only the person she backs up
        self.assertEqual(self._get(f"/hr/employees/{self.ids[MID]}/assets", self.AMY).status_code, 200)
        # Not Valinda's whole team, not anyone else's, and never the rest of People.
        for other in (LOW, OUT, VAL):
            self.assertEqual(self._get(f"/hr/employees/{self.ids[other]}/assets", self.AMY).status_code, 404, other)
        self.assertEqual(self._get(f"/hr/life-events?employee_id={self.ids[MID]}", self.AMY).status_code, 403)
        os.environ["NEXUS_DEV_EMAIL"] = self.AMY
        self.assertEqual(self.client.put(f"/hr/employees/{self.ids[MID]}/compensation", json={}).status_code, 403)   # read only, like a manager
        # Hiring opens, for the company of the people she backs up; Exits by its own rule.
        self.assertEqual(self._get("/hr/candidates", self.AMY).status_code, 200)
        self.assertEqual(self._get("/exit-statements", self.AMY).status_code, 200)

    def test_the_borrowed_level_is_never_the_persons_own_grant(self):
        # ~40 readers ask _module_level for the People grant (confidential HR
        # tickets, Time Sheet edits, leave ...): a stand-in must read as none.
        self._amy_backs_up(MID)
        db = database.SessionLocal()
        try:
            self.assertEqual(auth.stand_in(self.AMY, db)["rank"], auth._MODULE_LEVEL_RANK["editor"])
            self.assertEqual(auth._module_level(self.AMY, "hr", db), 0)
            self.assertEqual(auth.people_level({"email": self.AMY, "level": 1}, db), 0)        # not marked: nothing
        finally:
            db.close()
        # Pay is not borrowed, and Time's team routes stay shut below the Manager tier.
        self.assertEqual(self._get(f"/hr/employees/{self.ids[MID]}/compensation", self.AMY).status_code, 403)
        self.assertIn(self._get("/timeclock/team", self.AMY).status_code, (401, 403))

    def test_nothing_is_borrowed_from_a_manager_with_no_people_access(self):
        self._amy_backs_up(LOW)             # Leo's manager is Mia, who has no People access
        me = self._get("/roles/me", self.AMY).json()
        self.assertEqual((me["hr_team"], me["stand_in_grants"]), (False, {}))
        self.assertEqual(self._get("/hr/employees", self.AMY).status_code, 403)

    def test_someone_with_their_own_people_grant_is_not_touched(self):
        self._amy_backs_up(MID)
        me = self._get("/roles/me", PEER).json()                              # supervisor tier + own grant
        self.assertEqual((me["hr_team"], me["stand_in_grants"]), (False, {}))

if __name__ == "__main__":
    unittest.main()
