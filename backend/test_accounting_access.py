"""Accounting: entity-level access, the book selector, column filters,
memorized reports and reporting packages (Neil and Charmi, Sep 25) - as tests.

A person with the Accounting grant and nexus_access_scopes rows (module
'accounting') reads only those entities and what sits under them: asking for
nothing answers with their own set, asking for an entity outside it is 403,
the consolidated dashboard and the accounting app are closed to them. A grant
without rows stays open. The accounting service itself is replaced by a
recorder - these tests never leave the machine.

    python -m unittest test_accounting_access
"""
import os
import unittest
import uuid

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient

import accounting_sso
import auth
import cache
import database
import main
import models
from routers import accounting, accounting_dashboard

models.Base.metadata.create_all(bind=database.engine)

OPEN = "open.acct.test@greensglobal.com"          # accounting:viewer, no limit
LIMITED = "limited.acct.test@greensglobal.com"    # accounting:viewer, entities 15000 + 56000
ONE = "one.acct.test@greensglobal.com"            # accounting:viewer, entity 15000 only
MANAGER = "manager.acct.test@greensglobal.com"    # accounting:full
GROUP_V = "grp-acct-test-viewer"
GROUP_F = "grp-acct-test-full"
EVERYONE = (OPEN, LIMITED, ONE, MANAGER)

ENTITIES = [
    {"code": "12000", "name": "Greens Global, Inc.", "parent_code": None},
    {"code": "15000", "name": "Greens Escondido, LLC.", "parent_code": None},
    {"code": "15000-1", "name": "Escondido Unit 1", "parent_code": None},      # Intacct child-code convention
    {"code": "15900", "name": "Escondido Annex", "parent_code": "15000"},      # parent chain
    {"code": "56000", "name": "MCD Services, Inc.", "parent_code": None},
    {"code": "90000", "name": "Family Trust", "parent_code": None},
]
ENTRY = "11111111-2222-3333-4444-555555555555"


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email


class AccountingAccessTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._cleanup()
        db = database.SessionLocal()
        try:
            db.add(models.NexusGroup(id=GROUP_V, name="Accounting Test Viewers", allowed_modules="accounting:viewer,accounting-app:viewer"))
            db.add(models.NexusGroup(id=GROUP_F, name="Accounting Test Managers", allowed_modules="accounting:full"))
            for em in (OPEN, LIMITED, ONE):
                db.add(models.NexusGroupMember(group_id=GROUP_V, email=em))
            db.add(models.NexusGroupMember(group_id=GROUP_F, email=MANAGER))
            for em, codes in ((LIMITED, ("15000", "56000")), (ONE, ("15000",))):
                for code in codes:
                    db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=em, module_id="accounting", scope_type="ledger", scope_id=code))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()

        # The accounting service, recorded instead of called.
        self.calls = []
        self.entry_lines = [{"location": "15000"}, {"location": "15000-1"}]

        self.journals = [{"symbol": "APJ", "title": "Accounts Payable", "kind": "ap"}, {"symbol": "GJ", "title": "General Journal", "kind": "general"},
                         {"symbol": "STAT", "title": "Units", "kind": "statistical"}, {"symbol": "UDJ1", "title": "Allocations", "kind": "nonsense"}]

        async def fake_get(path, params):
            clean = {k: v for k, v in params.items() if v is not None}
            self.calls.append((path, clean))
            if path.endswith("/reports/locations"):
                return {"ok": True, "entities": ENTITIES}
            if path.endswith("/journals"):
                if self.journals is None:
                    raise accounting.UpstreamError(404, "Accounting service returned 404")
                return {"ok": True, "journals": self.journals}
            if path.endswith("/reports/cash-position"):
                bal = {"15000": 100.25, "56000": 50.5}.get(clean.get("location"), 1000.0)
                return {"ok": True, "location": clean.get("location"), "total": bal,
                        "accounts": [{"gl_code": "10100", "account_name": "Operating", "balance": bal, "last_activity": f"2026-09-{'20' if clean.get('location') == '56000' else '10'}"}]}
            if path.endswith("/entry"):
                return {"ok": True, "entry": {"id": ENTRY}, "lines": self.entry_lines, "intacct": []}
            if path.endswith("/intacct/user-entities"):
                return {"ok": True, "notes": ["USERINFO fields Intacct would not give: USERTYPE."], "generated_at": "2026-09-30T12:00:00Z", "users": [
                    {"login": "open", "id": "open", "name": "Open Person", "email": OPEN, "status": "active", "type": "", "restricted": True, "entities": ["12000", "56000"], "departments": ["9100"]},
                    {"login": "limited", "id": "limited", "name": "Limited Person", "email": LIMITED, "status": "active", "type": "", "restricted": False, "entities": [], "departments": []},
                    {"login": "ghost", "id": "ghost", "name": "Nobody Here", "email": "ghost@elsewhere.com", "status": "inactive", "type": "", "restricted": True, "entities": ["15000"], "departments": []},
                    # Restricted in Intacct, but the rows could not be read (10/02): shown as unknown, never applied.
                    {"login": "blind", "id": "blind", "name": "One Person", "email": ONE, "status": "active", "type": "", "restricted": True, "entitiesKnown": False, "entities": [], "departments": []},
                ]}
            return {"ok": True, "echo": clean}

        self._get = accounting._acct_get
        accounting._acct_get = fake_get
        self._dash = accounting_dashboard._get

        async def fake_dash(op, params, fresh_by=None):
            return {"ok": True, "op": op}
        accounting_dashboard._get = fake_dash
        self._base, self._key = accounting._ACCT_BASE, accounting._ACCT_KEY
        accounting._ACCT_BASE, accounting._ACCT_KEY = "http://accounting.invalid", "test-key"

    def tearDown(self):
        accounting._acct_get = self._get
        accounting_dashboard._get = self._dash
        accounting._ACCT_BASE, accounting._ACCT_KEY = self._base, self._key
        self._cleanup()
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()

    def _cleanup(self):
        db = database.SessionLocal()
        try:
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_((GROUP_V, GROUP_F))).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_((GROUP_V, GROUP_F))).delete(synchronize_session=False)
            db.query(models.NexusAccessScope).filter(models.NexusAccessScope.email.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AccountingReportPackage).filter(models.AccountingReportPackage.owner_email.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AccountingSavedReport).filter(models.AccountingSavedReport.owner_email.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AccountingUserPref).filter(models.AccountingUserPref.email.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AuditLog).filter(models.AuditLog.action == "accounting_entity_access_set", models.AuditLog.resource_id.in_(EVERYONE)).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _sent(self, path_end):
        return [p for (path, p) in self.calls if path.endswith(path_end)]

    # ── reports ─────────────────────────────────────────────────────────────
    def test_open_caller_passes_through(self):
        _as(OPEN)
        r = self.client.get("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&location=90000")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._sent("/reports/pnl")[-1], {"from": "2026-09-01", "to": "2026-09-25", "location": "90000"})
        self.client.get("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25")
        self.assertEqual(self._sent("/reports/pnl")[-1], {"from": "2026-09-01", "to": "2026-09-25"})

    def test_book(self):
        _as(OPEN)
        self.client.get("/accounting/reports/balance-sheet?asof=2026-09-25&book=cash")
        self.assertEqual(self._sent("/reports/balance-sheet")[-1], {"asof": "2026-09-25", "book": "cash"})
        # Accrual is the accounting app's default and is left off.
        self.client.get("/accounting/reports/trial-balance?from=2026-09-01&to=2026-09-25&book=accrual")
        self.assertNotIn("book", self._sent("/reports/trial-balance")[-1])
        self.assertEqual(self.client.get("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&book=both").status_code, 400)

    def test_limited_caller_asking_for_nothing_gets_their_own_entities(self):
        _as(LIMITED)
        r = self.client.get("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25")
        self.assertEqual(r.status_code, 200, r.text)
        sent = self._sent("/reports/pnl")[-1]
        self.assertEqual(sent.get("locations"), "15000,56000")
        self.assertNotIn("location", sent)

    def test_one_entity_travels_as_location(self):
        # `locations` with a single code is read as "no filter" by the accounting
        # app's fast path - a single entity must always be `location`.
        _as(ONE)
        self.client.get("/accounting/reports/trial-balance?from=2026-09-01&to=2026-09-25")
        sent = self._sent("/reports/trial-balance")[-1]
        self.assertEqual(sent.get("location"), "15000")
        self.assertNotIn("locations", sent)

    def test_limited_caller_cannot_reach_outside(self):
        _as(LIMITED)
        for url in ("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&location=90000",
                    "/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&locations=15000,12000",
                    "/accounting/reports/balance-sheet?asof=2026-09-25&location=12000",
                    "/accounting/reports/cash-position?location=90000",
                    "/accounting/search?q=amazon&location=12000"):
            r = self.client.get(url)
            self.assertEqual(r.status_code, 403, url)
        self.assertEqual([p for (path, p) in self.calls if not path.endswith("/reports/locations")], [], "nothing may reach the accounting service")

    def test_children_come_with_the_entity(self):
        _as(ONE)
        for child in ("15000-1", "15900"):
            r = self.client.get(f"/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&location={child}")
            self.assertEqual(r.status_code, 200, child)
            self.assertEqual(self._sent("/reports/pnl")[-1].get("location"), child)

    def test_locations_list_is_filtered(self):
        _as(ONE)
        r = self.client.get("/accounting/reports/locations").json()
        self.assertEqual(sorted(e["code"] for e in r["entities"]), ["15000", "15000-1", "15900"])
        self.assertTrue(r["limited"])
        _as(OPEN)
        self.assertEqual(len(self.client.get("/accounting/reports/locations").json()["entities"]), len(ENTITIES))

    def test_dimension_lists_are_held_to_the_limit(self):
        # Vendors, customers, employees, projects and items are every code on
        # the WHOLE ledger - the accounting app keeps no entity against them.
        _as(OPEN)
        r = self.client.get("/accounting/reports/dimensions?kind=vendor")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._sent("/reports/dimensions")[-1], {"kind": "vendor"})
        _as(LIMITED)
        asked = len(self._sent("/reports/dimensions"))
        for kind in ("vendor", "customer", "employee", "project", "item"):
            self.assertEqual(self.client.get(f"/accounting/reports/dimensions?kind={kind}").status_code, 403, kind)
        self.assertEqual(len(self._sent("/reports/dimensions")), asked)      # refused before the ledger is read
        # Departments are the Intacct department list, not ledger rows.
        self.assertEqual(self.client.get("/accounting/reports/dimensions?kind=department").status_code, 200)
        self.assertEqual(self.client.get("/accounting/reports/dimensions?kind=nonsense").status_code, 400)

    def test_cash_position_adds_up_several_entities(self):
        _as(LIMITED)
        r = self.client.get("/accounting/reports/cash-position?asof=2026-09-25").json()
        self.assertEqual(r["total"], 150.75)
        self.assertEqual(r["accounts"], [{"gl_code": "10100", "account_name": "Operating", "balance": 150.75, "last_activity": "2026-09-20"}])
        self.assertEqual(sorted(p["location"] for p in self._sent("/reports/cash-position")), ["15000", "56000"])

    def test_cash_of_a_sub_entity_is_in_its_parent_already(self):
        _as(OPEN)
        r = self.client.get("/accounting/reports/cash-position?asof=2026-09-25&locations=15000,15000-1,56000").json()
        self.assertEqual(r["total"], 150.75)
        self.assertEqual(sorted(p["location"] for p in self._sent("/reports/cash-position")), ["15000", "56000"])
        r = self.client.get("/accounting/reports/cash-position?asof=2026-09-26&locations=15000,15000-1").json()
        self.assertEqual(r["total"], 100.25)

    def test_columns_are_held_to_the_same_limit(self):
        # The Columns layouts (By Month, By Entity ...) read through one route.
        _as(OPEN)
        r = self.client.get("/accounting/reports/buckets?from=2026-01-01&to=2026-09-28&by=month&book=cash&vendor=V1")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._sent("/reports/buckets")[-1], {"from": "2026-01-01", "to": "2026-09-28", "by": "month", "book": "cash", "vendor": "V1"})
        # A balance sheet column has no start.
        self.client.get("/accounting/reports/buckets?to=2026-09-28&by=entity")
        self.assertEqual(self._sent("/reports/buckets")[-1], {"to": "2026-09-28", "by": "entity"})
        self.assertEqual(self.client.get("/accounting/reports/buckets?to=2026-09-28&by=weekday").status_code, 400)
        _as(LIMITED)
        self.client.get("/accounting/reports/buckets?to=2026-09-28&by=entity")
        self.assertEqual(self._sent("/reports/buckets")[-1], {"to": "2026-09-28", "by": "entity", "locations": "15000,56000"})
        self.assertEqual(self.client.get("/accounting/reports/buckets?to=2026-09-28&by=entity&location=12000").status_code, 403)
        _as(ONE)
        self.client.get("/accounting/reports/buckets?to=2026-09-28&by=department")
        self.assertEqual(self._sent("/reports/buckets")[-1], {"to": "2026-09-28", "by": "department", "location": "15000"})

    def test_journals_travel_on_the_five_report_reads(self):
        """Neil, 10/02: the Journals filter (AP, AR, user defined, statistical)
        passes through as `journals` on pnl, balance-sheet, trial-balance,
        buckets and search (CONTRACT2 J2); empty = every journal, as before."""
        _as(OPEN)
        self.client.get("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&journals=apj,ARJ,apj")
        self.assertEqual(self._sent("/reports/pnl")[-1]["journals"], "APJ,ARJ")
        self.client.get("/accounting/reports/balance-sheet?asof=2026-09-25&journals=GJ")
        self.assertEqual(self._sent("/reports/balance-sheet")[-1]["journals"], "GJ")
        self.client.get("/accounting/reports/trial-balance?from=2026-09-01&to=2026-09-25&journals=GJ,PRJ")
        self.assertEqual(self._sent("/reports/trial-balance")[-1]["journals"], "GJ,PRJ")
        self.client.get("/accounting/reports/buckets?to=2026-09-28&by=month&journals=STAT")
        self.assertEqual(self._sent("/reports/buckets")[-1]["journals"], "STAT")
        self.client.get("/accounting/search?q=amazon&journals=APJ")
        self.assertEqual(self._sent("/search")[-1]["journals"], "APJ")
        self.client.get("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&journals=")
        self.assertNotIn("journals", self._sent("/reports/pnl")[-1])
        self.assertEqual(self.client.get("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&journals=A%20B").status_code, 400)

    def test_journal_list_and_not_available_yet(self):
        """GET /accounting/journals (CONTRACT2 J1): symbols with their kind, an
        unknown kind read as user defined; the accounting app's 404 answers
        {available: false} so the filter can say "Not available yet"."""
        _as(LIMITED)
        r = self.client.get("/accounting/journals")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["available"])
        self.assertEqual([(j["symbol"], j["kind"]) for j in r.json()["journals"]], [("GJ", "general"), ("APJ", "ap"), ("UDJ1", "user"), ("STAT", "statistical")])
        self.journals = None
        accounting._ACCT_CACHE.clear()
        self.assertEqual(self.client.get("/accounting/journals").json(), {"available": False, "journals": []})

    # ── search, entry ───────────────────────────────────────────────────────
    def test_search_limit_and_column_filters(self):
        _as(LIMITED)
        r = self.client.get('/accounting/search', params={"q": "amazon", "cols": '{"description": " %amazon ", "debit": ".55", "nonsense": "x", "date": ""}'})
        self.assertEqual(r.status_code, 200, r.text)
        sent = self._sent("/search")[-1]
        self.assertEqual(sent["locations"], "15000,56000")
        self.assertEqual(sent["cols"], '{"debit": ".55", "description": "%amazon"}')
        self.assertEqual(self.client.get('/accounting/search', params={"q": "amazon", "cols": "not json"}).status_code, 400)
        self.assertEqual(self.client.get('/accounting/search', params={"q": "amazon", "cols": "[1]"}).status_code, 400)

    def test_entry_with_a_line_outside_is_closed(self):
        _as(ONE)
        self.assertEqual(self.client.get(f"/accounting/entry/{ENTRY}").status_code, 200)
        self.entry_lines = [{"location": "15000"}, {"location": "90000"}]
        self.assertEqual(self.client.get(f"/accounting/entry/{ENTRY}").status_code, 403)
        _as(OPEN)
        self.assertEqual(self.client.get(f"/accounting/entry/{ENTRY}").status_code, 200)

    # ── consolidated surfaces ───────────────────────────────────────────────
    def test_dashboard_and_app_are_closed_to_a_limited_caller(self):
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/dashboard/entities").status_code, 403)
        self.assertEqual(self.client.get("/accounting/dashboard/ledger?from=2026-01-01&to=2026-09-30").status_code, 403)
        self.assertEqual(self.client.post("/accounting/launch").status_code, 403)
        _as(OPEN)
        self.assertEqual(self.client.get("/accounting/dashboard/entities").status_code, 200)

    def test_sso_sync_leaves_limited_people_out(self):
        emails = accounting_sso.qualifying_emails()
        self.assertIn(OPEN, emails)
        self.assertNotIn(LIMITED, emails)
        self.assertNotIn(ONE, emails)

    def test_sso_sync_and_launch_keep_to_one_rule(self):
        # An Administrator is limited too (Neil, 11/02/2026); the sync added every one back.
        db = database.SessionLocal()
        try:
            db.add(models.NexusRole(email="adm.sso.test@greensglobal.com", role="administrator"))
            db.add(models.NexusRole(email="own.sso.test@greensglobal.com", role="owner"))
            db.commit()
            emails = accounting_sso.qualifying_emails()
            self.assertNotIn("adm.sso.test@greensglobal.com", emails)
            self.assertIn("own.sso.test@greensglobal.com", emails)
        finally:
            db.query(models.NexusRole).filter(models.NexusRole.email.like("%.sso.test@greensglobal.com")).delete(synchronize_session=False)
            db.commit()
            db.close()

    def test_a_restriction_nothing_explains_is_unknown(self):
        from routers.accounting_saved import _intacct_preview
        db = database.SessionLocal()
        try:
            def unknown(**u):
                return _intacct_preview(db, {"users": [{"email": ONE, "restricted": True, "entities": [], "departments": [], **u}]})[0]["unknown"]
            self.assertTrue(unknown())                                            # no word on whether they were read
            self.assertTrue(unknown(entitiesKnown=True))
            self.assertFalse(unknown(entitiesKnown=True, departments=["9100"]))   # restricted by department alone
            self.assertFalse(unknown(entities=["15000"]))
        finally:
            db.close()

    def test_access_me(self):
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/access/me").json(), {"limited": True, "entities": ["15000", "56000"], "mayPost": False})
        _as(OPEN)
        self.assertEqual(self.client.get("/accounting/access/me").json(), {"limited": False, "entities": [], "mayPost": False})

    # ── who sets the limits ─────────────────────────────────────────────────
    def test_setting_limits(self):
        _as(OPEN)
        self.assertEqual(self.client.get("/accounting/access").status_code, 403)
        self.assertEqual(self.client.put(f"/accounting/access/{ONE}", json={"entities": []}).status_code, 403)
        _as(MANAGER)
        people = {p["email"]: p for p in self.client.get("/accounting/access").json()["people"]}
        self.assertEqual(people[LIMITED]["entities"], ["15000", "56000"])
        self.assertEqual(people[OPEN]["entities"], [])
        r = self.client.put(f"/accounting/access/{OPEN}", json={"entities": ["56000", " 12000 ", "56000", ""]})
        self.assertEqual(r.json(), {"email": OPEN, "entities": ["12000", "56000"]})
        _as(OPEN)
        self.assertEqual(self.client.get("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&location=90000").status_code, 403)
        _as(MANAGER)
        self.client.put(f"/accounting/access/{OPEN}", json={"entities": []})
        _as(OPEN)
        self.assertEqual(self.client.get("/accounting/reports/pnl?from=2026-09-01&to=2026-09-25&location=90000").status_code, 200)
        # Nobody lifts their own limit.
        _as(MANAGER)
        self.assertEqual(self.client.put(f"/accounting/access/{MANAGER}", json={"entities": []}).status_code, 400)
        # A Full holder who is limited themselves manages nobody's limits (Oct
        # 17 review) - otherwise two of them could lift each other.
        self.client.put(f"/accounting/access/{ONE}", json={"entities": ["56000"]})
        db = database.SessionLocal()
        try:
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=MANAGER, module_id="accounting",
                                           scope_type="ledger", scope_id="15000"))
            db.commit()
        finally:
            db.close()
        self.assertEqual(self.client.get("/accounting/access").status_code, 403)
        self.assertEqual(self.client.put(f"/accounting/access/{ONE}", json={"entities": []}).status_code, 403)
        self.assertEqual(self.client.post("/accounting/access/intacct/apply", json={"emails": [ONE]}).status_code, 403)
        _as(ONE)
        self.assertEqual(self.client.get("/accounting/access/me").json()["entities"], ["56000"])
        db = database.SessionLocal()
        try:
            self.assertEqual(db.query(models.AuditLog).filter(models.AuditLog.action == "accounting_entity_access_set", models.AuditLog.resource_id == OPEN).count(), 2)
        finally:
            db.close()

    def test_administrators_and_owners_are_listed(self):
        """Neil, 10/14: "we are missing a bunch of users ... because we are
        'Administrators', but we should still show up". Tiers (Neil,
        11/02/2026): a Super Administrator is listed as every entity and
        cannot be limited; an Administrator is walled - listed as a Full
        holder whose entities are set here, and reads nothing until they are."""
        admin, owner = "admin.acct.test@greensglobal.com", "owner.acct.test@greensglobal.com"
        db = database.SessionLocal()
        try:
            db.add(models.NexusRole(email=admin, role="administrator"))
            db.add(models.NexusRole(email=owner, role="owner"))
            db.commit()
        finally:
            db.close()
        getattr(auth, "_role_cache", {}).clear()
        try:
            _as(MANAGER)
            people = {p["email"]: p for p in self.client.get("/accounting/access").json()["people"]}
            self.assertEqual((people[admin]["level"], people[admin]["admin"], people[admin]["entities"], people[admin]["hasGrant"]), ("full", "", [], True))
            self.assertEqual((people[owner]["level"], people[owner]["admin"]), ("owner", "owner"))
            self.assertEqual(people[OPEN]["admin"], "")
            self.assertEqual(self.client.put(f"/accounting/access/{owner}", json={"entities": ["15000"]}).status_code, 400)
            # The Administrator reads nothing until entities are set, then those only.
            from routers import accounting as acct
            db = database.SessionLocal()
            try:
                self.assertEqual(acct.allowed_entities({"email": admin, "level": 4}, db), set())
                self.assertIsNone(acct.allowed_entities({"email": owner, "level": 5}, db))
            finally:
                db.close()
            self.assertEqual(self.client.put(f"/accounting/access/{admin}", json={"entities": ["15000"]}).status_code, 200)
            db = database.SessionLocal()
            try:
                self.assertEqual(acct.allowed_entities({"email": admin, "level": 4}, db), {"15000"})
                db.query(models.NexusAccessScope).filter(models.NexusAccessScope.email == admin).delete(synchronize_session=False)
                db.commit()
            finally:
                db.close()
        finally:
            db = database.SessionLocal()
            try:
                db.query(models.NexusRole).filter(models.NexusRole.email.in_((admin, owner))).delete(synchronize_session=False)
                db.commit()
            finally:
                db.close()
            getattr(auth, "_role_cache", {}).clear()

    def test_last_opened_is_stamped_and_listed(self):
        """Opening Accounting stamps the caller's row; the Access tab lists it
        (Charmi, call of 09/29)."""
        _as(OPEN)
        self.assertEqual(self.client.post("/accounting/opened").json(), {"ok": True})
        self.assertEqual(self.client.post("/accounting/opened").json(), {"ok": True})
        _as(MANAGER)
        people = {p["email"]: p for p in self.client.get("/accounting/access").json()["people"]}
        self.assertEqual(people[OPEN]["opens"], 2)
        self.assertTrue(people[OPEN]["lastOpened"].startswith("20"))
        self.assertEqual((people[LIMITED]["opens"], people[LIMITED]["lastOpened"]), (0, ""))

    def test_entity_access_from_intacct(self):
        """Intacct's user restrictions, matched to Nexus people by email, previewed
        and applied to the people ticked (Visesh, 09/30)."""
        db = database.SessionLocal()
        try:
            db.add(models.NexusEmployee(id="emp-acct-test-open", first_name="Open", last_name="Person", work_email=OPEN))
            db.add(models.NexusEmployee(id="emp-acct-test-limited", first_name="Limited", last_name="Person", work_email=LIMITED))
            db.add(models.NexusEmployee(id="emp-acct-test-one", first_name="One", last_name="Person", work_email=ONE))
            db.commit()
        finally:
            db.close()
        try:
            _as(OPEN)
            self.assertEqual(self.client.get("/accounting/access/intacct").status_code, 403)
            _as(MANAGER)
            r = self.client.get("/accounting/access/intacct")
            self.assertEqual(r.status_code, 200, r.text)
            rows = {p["login"]: p for p in r.json()["people"]}
            self.assertEqual((rows["open"]["matched"], rows["open"]["entities"], rows["open"]["current"], rows["open"]["differs"]), (True, ["12000", "56000"], [], True))
            self.assertEqual((rows["limited"]["matched"], rows["limited"]["entities"], rows["limited"]["current"], rows["limited"]["differs"]), (True, [], ["15000", "56000"], True))
            self.assertFalse(rows["ghost"]["matched"])
            self.assertEqual((rows["blind"]["matched"], rows["blind"]["unknown"], rows["blind"]["differs"]), (True, True, False))
            self.assertFalse(rows["open"]["unknown"])
            self.assertIn("USERTYPE", r.json()["notes"][0])
            # Apply to two: one gets Intacct's list, the unrestricted one has the limit lifted; the ghost is skipped.
            a = self.client.post("/accounting/access/intacct/apply", json={"emails": [OPEN, LIMITED, ONE, "ghost@elsewhere.com"]})
            self.assertEqual(a.status_code, 200, a.text)
            self.assertEqual(sorted((x["email"], x["entities"]) for x in a.json()["applied"]), sorted([(OPEN, ["12000", "56000"]), (LIMITED, [])]))
            people = {p["email"]: p for p in self.client.get("/accounting/access").json()["people"]}
            self.assertEqual(people[OPEN]["entities"], ["12000", "56000"])
            self.assertEqual(people.get(LIMITED, {}).get("entities", []), [])
            self.assertEqual(self.client.post("/accounting/access/intacct/apply", json={"emails": []}).status_code, 400)
        finally:
            db = database.SessionLocal()
            try:
                db.query(models.NexusEmployee).filter(models.NexusEmployee.id.in_(["emp-acct-test-open", "emp-acct-test-limited", "emp-acct-test-one"])).delete(synchronize_session=False)
                db.commit()
            finally:
                db.close()

    def test_share_and_email_a_statement(self):
        """Export -> Share memorizes the view for the team and tells the person;
        Export -> Email goes from the sender's own mailbox with the file attached
        (Charmi, call of 09/29). Graph is replaced by a recorder."""
        import graph_mail
        _as(OPEN)
        cfg = {"report": "pnl", "preset": "ytd", "book": "accrual", "entities": ["15000"], "dims": {}}
        r = self.client.post("/accounting/reports/share", json={"recipient": LIMITED, "name": "September P&L", "config": cfg, "message": "Have a look."})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertTrue(r.json()["report"]["shared"])
        db = database.SessionLocal()
        try:
            n = db.query(models.NexusNotification).filter(models.NexusNotification.recipient == LIMITED, models.NexusNotification.type == "accounting_report_shared").first()
            self.assertIsNotNone(n)
            self.assertIn("September P&L", n.title)
            self.assertEqual(n.priority, 0)
            db.query(models.NexusNotification).filter(models.NexusNotification.type == "accounting_report_shared").delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()
        self.assertEqual(self.client.post("/accounting/reports/share", json={"recipient": OPEN, "name": "Me", "config": cfg}).status_code, 400)

        sent = []
        def fake_send(**kw):
            sent.append(kw)
            return {"messageId": "m1", "conversationId": "", "internetMessageId": ""}
        real = (graph_mail.send_mail, graph_mail.graph_configured)
        graph_mail.send_mail, graph_mail.graph_configured = fake_send, lambda: True
        try:
            r = self.client.post("/accounting/reports/email", data={"to": "lender@bank.com, cfo@bank.com", "subject": "September statements", "message": "Attached."},
                                 files={"file": ("Income-Statement_15000.pdf", b"%PDF-1.4 test", "application/pdf")})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json()["from"], OPEN)
            self.assertEqual(sent[0]["from_email"], OPEN)
            self.assertEqual(sent[0]["to"], ["lender@bank.com", "cfo@bank.com"])
            self.assertEqual(sent[0]["attachments"][0][0], "Income-Statement_15000.pdf")
            self.assertEqual(self.client.post("/accounting/reports/email", data={"to": "nobody", "subject": "x"}, files={"file": ("a.pdf", b"x", "application/pdf")}).status_code, 400)
            self.assertEqual(self.client.post("/accounting/reports/email", data={"to": "a@b.co", "subject": "x"}, files={"file": ("a.exe", b"x", "application/octet-stream")}).status_code, 400)
        finally:
            graph_mail.send_mail, graph_mail.graph_configured = real

    def test_share_bells_only_people_who_can_open_accounting(self):
        """Neil's review (Oct 20): Share told anyone typed in. Someone without
        the Accounting grant is skipped (and counted); the report is still
        memorized for the team."""
        outsider = "no.grant.acct.test@greensglobal.com"
        _as(OPEN)
        cfg = {"report": "pnl", "preset": "ytd", "book": "accrual", "entities": ["15000"], "dims": {}}
        r = self.client.post("/accounting/reports/share", json={"recipient": outsider, "name": "Outsider P&L", "config": cfg})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual((r.json()["notified"], r.json()["skipped"]), (0, 1))
        self.assertTrue(r.json()["report"]["shared"])
        r = self.client.post("/accounting/reports/share", json={"recipient": MANAGER, "name": "Manager P&L", "config": cfg})
        self.assertEqual((r.json()["notified"], r.json()["skipped"]), (1, 0))
        db = database.SessionLocal()
        try:
            got = {n.recipient for n in db.query(models.NexusNotification).filter(models.NexusNotification.type == "accounting_report_shared").all()}
            db.query(models.NexusNotification).filter(models.NexusNotification.type == "accounting_report_shared").delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()
        self.assertIn(MANAGER, got)
        self.assertNotIn(outsider, got)

    def test_email_audit_write_runs_off_the_event_loop(self):
        """Neil's review (Oct 20): the audit row of an emailed statement was
        written and committed on the event loop. It runs in a thread now."""
        import asyncio
        import graph_mail

        def on_loop() -> bool:
            try:
                asyncio.get_running_loop()
                return True
            except RuntimeError:
                return False
        seen = []
        real_audit = models.AuditLog

        def audit(**kw):
            seen.append((kw.get("action"), on_loop()))
            return real_audit(**kw)
        real = (graph_mail.send_mail, graph_mail.graph_configured)
        graph_mail.send_mail, graph_mail.graph_configured = (lambda **kw: {"messageId": "m1"}), (lambda: True)
        models.AuditLog = audit
        try:
            _as(OPEN)
            r = self.client.post("/accounting/reports/email", data={"to": "lender@bank.com", "subject": "Statements"},
                                 files={"file": ("s.pdf", b"%PDF-1.4 test", "application/pdf")})
        finally:
            models.AuditLog = real_audit
            graph_mail.send_mail, graph_mail.graph_configured = real
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([s for s in seen if s[0] == "accounting_report_emailed"], [("accounting_report_emailed", False)])

    # ── memorized reports and packages ──────────────────────────────────────
    def test_memorized_reports(self):
        cfg = {"report": "pnl", "preset": "ytd", "book": "cash", "entities": ["15000"], "dims": {"vendor": ["V1"]}}
        _as(OPEN)
        a = self.client.post("/accounting/saved-reports", json={"name": " GG Inc Income Statement ", "config": cfg})
        self.assertEqual(a.status_code, 201, a.text)
        self.assertEqual(a.json()["name"], "GG Inc Income Statement")
        # The same name again replaces it.
        b = self.client.post("/accounting/saved-reports", json={"name": "GG Inc Income Statement", "config": {**cfg, "book": "accrual"}})
        self.assertEqual(b.json()["id"], a.json()["id"])
        self.assertEqual(len(self.client.get("/accounting/saved-reports").json()), 1)
        self.assertEqual(self.client.post("/accounting/saved-reports", json={"name": "x", "config": {"report": "nope"}}).status_code, 400)
        self.assertEqual(self.client.post("/accounting/saved-reports", json={"name": "  ", "config": cfg}).status_code, 400)
        rid = a.json()["id"]
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/saved-reports").json(), [])
        self.assertEqual(self.client.delete(f"/accounting/saved-reports/{rid}").status_code, 404)
        _as(OPEN)
        self.client.patch(f"/accounting/saved-reports/{rid}", json={"shared": True})
        _as(LIMITED)
        seen = self.client.get("/accounting/saved-reports").json()
        self.assertEqual([(r["id"], r["mine"]) for r in seen], [(rid, False)])
        self.assertEqual(self.client.delete(f"/accounting/saved-reports/{rid}").status_code, 403)
        _as(OPEN)
        self.assertEqual(self.client.delete(f"/accounting/saved-reports/{rid}").status_code, 204)

    def test_packages(self):
        _as(OPEN)
        r1 = self.client.post("/accounting/saved-reports", json={"name": "Income Statement", "config": {"report": "pnl"}}).json()["id"]
        r2 = self.client.post("/accounting/saved-reports", json={"name": "Balance Sheet", "config": {"report": "balance-sheet"}}).json()["id"]
        p = self.client.post("/accounting/packages", json={"name": "F&M Bank - Valley Center", "items": [{"reportId": r2}, {"reportId": r1, "title": "Income Statement - YTD"}]})
        self.assertEqual(p.status_code, 201, p.text)
        self.assertEqual([(i["reportId"], i["title"], i["missing"]) for i in p.json()["items"]],
                         [(r2, "Balance Sheet", False), (r1, "Income Statement - YTD", False)])
        self.assertEqual(self.client.post("/accounting/packages", json={"name": "x", "items": [{"reportId": "not-a-report"}]}).status_code, 400)
        # A deleted report leaves a visible gap, not a shorter package.
        self.client.delete(f"/accounting/saved-reports/{r1}")
        items = self.client.get("/accounting/packages").json()[0]["items"]
        self.assertEqual([(i["reportId"], i["missing"]) for i in items], [(r2, False), (r1, True)])
        pid = p.json()["id"]
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/packages").json(), [])
        self.assertEqual(self.client.delete(f"/accounting/packages/{pid}").status_code, 404)
        _as(OPEN)
        self.assertEqual(self.client.put(f"/accounting/packages/{pid}", json={"name": "Renamed", "items": [{"reportId": r2}]}).json()["name"], "Renamed")
        self.assertEqual(self.client.delete(f"/accounting/packages/{pid}").status_code, 204)

    def test_layout_is_each_persons_own(self):
        _as(OPEN)
        self.assertEqual(self.client.get("/accounting/prefs").json(), {"prefs": {}, "updatedAt": ""})
        layout = {"lines": {"hidden": ["doc"], "widths": {"description": 520}}, "density": "condensed"}
        saved = self.client.put("/accounting/prefs", json={"prefs": layout}).json()
        self.assertEqual(saved["prefs"], layout)
        self.assertTrue(saved["updatedAt"])
        # The read says when it was saved, so a browser can tell a newer copy from its own unsent one.
        self.assertEqual(self.client.get("/accounting/prefs").json(), {"prefs": layout, "updatedAt": saved["updatedAt"]})
        self.assertGreater(self.client.put("/accounting/prefs", json={"prefs": layout}).json()["updatedAt"], saved["updatedAt"])
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/prefs").json(), {"prefs": {}, "updatedAt": ""})
        self.assertEqual(self.client.put("/accounting/prefs", json={"prefs": {"x": "y" * 130000}}).status_code, 400)

    def test_saved_table_views_fit_and_stay_each_persons_own(self):
        # 10/23 meeting, item 01: saved views (filters, sort, columns per
        # table) are kept in the person's own layout. Thirty views with
        # twenty rules each still save, and nobody else reads them.
        rule = {"id": "r1", "col": "customer", "op": "contains", "a": "Greens Austin", "b": ""}
        state = {"rules": [rule] * 20, "match": "any", "picks": {"vendor": {"out": ["Home Depot"] * 20}},
                 "sort": {"col": "credit", "dir": "desc"}, "order": ["date", "entry", "account"], "vis": {"memo": True}, "widths": {"description": 320}}
        views = {"ledger-lines": {"active": "v1", "list": [{"id": f"v{i}", "name": f"View {i}", "state": state} for i in range(30)]}}
        _as(OPEN)
        res = self.client.put("/accounting/prefs", json={"prefs": {"tableViews": views}})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.client.get("/accounting/prefs").json()["prefs"]["tableViews"]["ledger-lines"]["active"], "v1")
        _as(LIMITED)
        self.assertNotIn("tableViews", self.client.get("/accounting/prefs").json()["prefs"])

    def test_upstream_reason_reaches_the_screen(self):
        class R:
            status_code = 500

            def __init__(self, body):
                self._body = body

            def json(self):
                if self._body is None:
                    raise ValueError("not json")
                return self._body
        self.assertIn("too many ledger lines", accounting._upstream_detail(R({"ok": False, "error": "canceling statement due to statement timeout"})))
        self.assertEqual(accounting._upstream_detail(R({"ok": False, "error": "org not found"})), "Accounting service: org not found")
        self.assertEqual(accounting._upstream_detail(R(None)), "Accounting service returned 500")


if __name__ == "__main__":
    unittest.main()
